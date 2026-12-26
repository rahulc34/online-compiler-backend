# Compiler / CloudIDE — Architecture Diagrams

Mermaid diagrams for the three documents in this folder:

1. [CloudIDE Backend Deployment & Architecture Guide](#1-cloudide-backend-deployment--architecture-guide)
2. [Compiler Architecture Documentation](#2-compiler-architecture-documentation)
3. [Compiler Execution Architecture & Failure Handling](#3-compiler-execution-architecture--failure-handling)

---

## 1. CloudIDE Backend Deployment & Architecture Guide

Source: `CloudIDE_Backend_Deployment_and_Architecture_Guide.pdf`

### 1.1 Production deployment topology

```mermaid
flowchart TD
    User["Browser"]

    subgraph Firebase["Firebase Hosting"]
        FE["React + Vite frontend<br/>cloudide.in / www.cloudide.in"]
    end

    DNS["GoDaddy DNS<br/>api.cloudide.in → static GCP IPv4"]

    subgraph VM["GCP VM: cloudide-backend · asia-south1-c · e2-standard-2 · Ubuntu 24.04"]
        Nginx["Nginx<br/>public :80 / :443<br/>Let's Encrypt TLS, HTTP→HTTPS"]
        API["Express API<br/>127.0.0.1:5000<br/>systemd: cloudide-api<br/>user: cloudide-api (no docker group)"]
        Redis[("Redis<br/>127.0.0.1:6379<br/>BullMQ queue")]
        Worker["Execution worker<br/>systemd: cloudide-worker<br/>user: cloudide-worker (+docker group)"]
        Docker["Docker Engine"]
        subgraph Images["Isolated language containers"]
            CPP["compiler-cpp"]
            JAVA["compiler-java"]
            NODE["compiler-node"]
            PY["compiler-python"]
        end
    end

    Atlas[("MongoDB Atlas<br/>app data + sessions<br/>(connect-mongo)")]

    User -- "HTTPS" --> FE
    FE -- "HTTPS /api/v1<br/>credentials included" --> DNS
    DNS --> Nginx
    Nginx -- "reverse proxy" --> API
    API --> Atlas
    API -- "enqueue job" --> Redis
    Redis -- "consume job" --> Worker
    Worker --> Atlas
    Worker --> Docker
    Docker --> CPP & JAVA & NODE & PY
```

### 1.2 Network exposure

```mermaid
flowchart LR
    Internet(("Internet"))

    subgraph Public["Publicly reachable"]
        P80["TCP 80 → redirects to HTTPS"]
        P443["TCP 443 Nginx"]
        P22["TCP 22 SSH<br/>(to be restricted)"]
    end

    subgraph Private["Loopback / private only — never expose"]
        P5000["5000 Express API"]
        P6379["6379 Redis"]
        P27017["27017 MongoDB"]
        P2375["2375 / 2376 Docker daemon"]
    end

    Internet --> P80 & P443 & P22
    P443 -- "proxy_pass 127.0.0.1:5000" --> P5000
    P5000 --> P6379
```

### 1.3 Manual deployment procedure (current fallback)

```mermaid
flowchart TD
    A["SSH to VM<br/>cd ~/cloudide/server"] --> B["git status<br/>(reconcile local lockfile changes)"]
    B --> C["git pull --ff-only origin main"]
    C --> D["npm ci"]
    D --> E["npm run build → dist/"]
    E --> F{"ci / tests / build OK?"}
    F -- "No" --> X["Stop — do not deploy"]
    F -- "Yes" --> G["systemctl restart cloudide-api<br/>systemctl restart cloudide-worker"]
    G --> H["systemctl status (both services)"]
    H --> I["curl 127.0.0.1:5000/api/health"]
```

---

## 2. Compiler Architecture Documentation

Source: `Compiler_Architecture_Documentation.pdf`

### 2.1 High-level components

```mermaid
flowchart TD
    User["User"] --> FE["React frontend<br/>Monaco editor · Input/Output UI"]
    FE -- "HTTP" --> API["Express API<br/>Auth · Zod validation · Execution routes"]

    API --> Mongo[("MongoDB<br/>Users · OTPs · Sessions · Executions")]
    API --> Redis[("Redis<br/>BullMQ queue · Concurrency slots<br/>Rate limits · Cancel events")]

    Redis --> Worker["Execution worker<br/>workers/execution.worker.ts"]
    Worker --> Mongo
    Worker --> Lang["Language execution services"]

    subgraph LangSvc["services/"]
        Lang --> CppS["cpp-execution.service"]
        Lang --> JavaS["java-execution.service"]
        Lang --> Script["script-execution.service"]
        Script --> PyS["python-execution.service"]
        Script --> JsS["javascript-execution.service"]
        Script --> TsS["typescript-execution.service"]
    end

    CppS & JavaS & PyS & JsS & TsS --> DockerSvc["docker.service.ts"]

    DockerSvc --> ICpp["compiler-cpp<br/>g++"]
    DockerSvc --> IJava["compiler-java<br/>OpenJDK 17"]
    DockerSvc --> IPy["compiler-python<br/>Python 3.12"]
    DockerSvc --> INode["compiler-node<br/>Node 22 + TypeScript"]
```

### 2.2 Code execution lifecycle

```mermaid
sequenceDiagram
    autonumber
    actor U as User
    participant FE as Frontend
    participant API as Express API
    participant DB as MongoDB
    participant R as Redis / BullMQ
    participant W as Worker
    participant L as Language service
    participant D as Docker service

    U->>FE: Click Run
    FE->>API: POST /api/v1/executions (language, files, stdin)
    API->>API: Auth + Zod validation + rate limit
    API->>DB: Create execution (status: queued)
    API->>R: Reserve per-user active slot
    API->>R: Enqueue BullMQ job
    API-->>FE: 202 Accepted + executionId
    R->>W: Deliver job
    W->>DB: Claim queued → running, heartbeat
    W->>L: Dispatch by language
    L->>D: Create restricted container + copy sources
    D->>D: Compile / validate, then run
    D-->>L: stdout, stderr, exit code, time, memory
    L-->>W: Execution result
    W->>DB: Persist final status + output
    W->>R: Release concurrency slot
    loop Until terminal status
        FE->>API: GET /api/v1/executions/:executionId
        API->>DB: Read record
        API-->>FE: Status / result
    end
```

### 2.3 Worker startup (`src/worker.ts`)

```mermaid
flowchart LR
    A["Connect MongoDB"] --> B["Recover stale executions<br/>execution-recovery.service"]
    B --> C["Clean up orphan containers<br/>docker-cleanup.service"]
    C --> D["Reconcile Redis slots<br/>execution-concurrency-recovery"]
    D --> E["Start cancellation listener"]
    E --> F["Start BullMQ worker"]
```

### 2.4 Admission control (rate limit + concurrency)

```mermaid
flowchart TD
    Req["POST /api/v1/executions"] --> Auth{"Authenticated?"}
    Auth -- "No" --> E401["401"]
    Auth -- "Yes" --> Rate{"Fixed-window counter<br/>≤ 10 requests / min?"}
    Rate -- "No" --> E429a["429 rate limited"]
    Rate -- "Yes" --> Slot{"Lua reserve in<br/>execution:active:{userId}<br/>(max 2 active)"}
    Slot -- "No" --> E429b["429 concurrency limit"]
    Slot -- "Yes" --> Queue["Enqueue job → 202"]
```

---

## 3. Compiler Execution Architecture & Failure Handling

Source: `Compiler_Execution_Architecture.pdf`

### 3.1 Architecture at a glance

```mermaid
flowchart TD
    S1["1. Client / API<br/>Accept code, language, stdin, user"] --> S2["2. MongoDB<br/>Persist record: queued"]
    S2 --> S3["3. Redis + BullMQ<br/>Reserve slot + enqueue job"]
    S3 --> S4["4. Worker<br/>Claim job, pick language runner"]
    S4 --> S5["5. Docker sandbox<br/>Compile + execute in isolation"]
    S5 --> S6["6. Result processing<br/>Output, errors, exit code, time, memory"]
    S6 --> S7["7. Cleanup<br/>Remove container, release slot"]
    S7 --> S8["8. Client result<br/>Client fetches status"]
```

> MongoDB is the source of truth. Redis/BullMQ only coordinates the work and does not store results.

### 3.2 Execution status model

```mermaid
stateDiagram-v2
    [*] --> queued: API persists record

    queued --> running: Worker atomic claim
    queued --> cancelled: Cancel while queued
    queued --> internal_error: Enqueue failed / retries exhausted

    running --> success
    running --> compilation_error
    running --> runtime_error
    running --> timeout
    running --> internal_error: Infra failure / stale heartbeat
    running --> cancelling: Cancel requested

    cancelling --> cancelled: Container terminated
    cancelling --> running: Cancel dispatch failed (restore)
    cancelling --> success: Finished before kill

    success --> [*]
    compilation_error --> [*]
    runtime_error --> [*]
    timeout --> [*]
    cancelled --> [*]
    internal_error --> [*]
```

`success`, `compilation_error`, `runtime_error`, `timeout`, `cancelled` and `internal_error` are terminal states and must never be overwritten.

### 3.3 Cancellation flow

```mermaid
flowchart TD
    Start["User requests cancellation"] --> Verify["API verifies ownership<br/>and current status"]
    Verify --> Which{"Current status?"}

    Which -- "terminal" --> Idem["Idempotent response<br/>do not overwrite result"]

    Which -- "queued" --> Q1["Remove BullMQ job if possible"]
    Q1 --> Q2["Atomically mark cancelled"]
    Q2 --> Rel["Release slot (idempotent)"]

    Which -- "running" --> R1["Atomic running → cancelling"]
    R1 --> R2["Publish Redis Pub/Sub cancel event"]
    R2 -- "publish fails" --> Restore["Restore running<br/>report service failure"]
    R2 --> L["Cancellation listener"]
    L --> Reg{"Container registered?"}
    Reg -- "Not yet" --> Pend["Remember pending cancel<br/>kill on registration"]
    Pend --> Kill
    Reg -- "Yes" --> Kill["Terminate container"]
    Kill -- "kill fails" --> Retry["Log + retry / recover"]
    Kill --> Fin["Mark cancelled if it wins<br/>the state transition"]
    Fin --> Rel
```

### 3.4 Failure handling by layer

```mermaid
flowchart LR
    subgraph Admission["Request & admission"]
        A1["Unauthenticated → 401"]
        A2["Invalid language / files / size → 400"]
        A3["Rate limit → 429"]
        A4["Concurrency limit → 429<br/>no leftover record or slot"]
    end

    subgraph QueueW["Queue & worker"]
        B1["Redis down → service error + reconcile"]
        B2["Enqueue fails → release slot, update record"]
        B3["Worker busy → job stays queued"]
        B4["Duplicate delivery → atomic claim, skip"]
        B5["Worker crash → BullMQ retry + stale recovery"]
        B6["Retries exhausted → internal_error + release slot"]
    end

    subgraph Exec["Compile & execute (user outcomes)"]
        C1["Compile fails → compilation_error"]
        C2["Non-zero exit → runtime_error"]
        C3["Infinite loop → timeout + kill container"]
        C4["Memory / CPU → Docker limits"]
        C5["Output flood → output cap"]
    end

    Admission --> QueueW --> Exec
```

### 3.5 Cleanup & crash recovery

```mermaid
flowchart TD
    Crash["Worker crash / host restart"] --> Boot["Worker restarts"]

    Boot --> R1["execution-recovery.service<br/>(database truth)"]
    R1 --> R1a["Find running executions with<br/>heartbeat older than 60s"]
    R1a --> R1b["Mark internal_error in MongoDB"]

    R1b --> R2["docker-cleanup.service<br/>(infrastructure truth)"]
    R2 --> R2a["Find managed orphan containers<br/>not tied to active executions"]
    R2a --> R2b["Kill + remove (retry on failure)"]

    R2b --> R3["execution-concurrency-recovery<br/>(Redis sync)"]
    R3 --> R3a["Remove slots for terminal / missing executions"]
    R3 --> R3b["Restore slots for active executions with no slot"]

    R3a & R3b --> Ready["Resume normal job processing"]
```
