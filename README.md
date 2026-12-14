# Routify — Davao–Mati Bus Tracking & Dispatch Management System

**ITPE 130 Final Project (Philippines)**  
A **terminal/checkpoint-based** real-time provincial bus tracking and dispatch management platform covering the official 11-checkpoint **Mati ↔ Davao** corridor — built with **zero-dependency OOP PHP 8.1+**, **Supabase PostgreSQL**, **Supabase Realtime**, and **HTML5 / CSS3 / Vanilla ES Modules JS + Bootstrap 5**.

---

## Core Architecture & Business Rules

- **Terminal / Checkpoint-Based Tracking:** No GPS hardware required; progress is logged by assigned terminal timekeepers across the 11 official checkpoints:  
  `Mati ↔ Manikling ↔ Lupon ↔ Banaybanay ↔ Pantukan ↔ Mabini ↔ Maco ↔ Tagum ↔ Carmen ↔ Panabo ↔ Davao`
- **Exactly 3 User Roles (No Conductor Role):**
  1. **Public / Commuter** — Read-only live tracking & published service advisories (**no login required**).
  2. **Admin** — Full fleet, driver, terminal, route/ETA duration, timekeeper (1-to-1), daily dispatch, trip scheduling, correction governance, announcements, and reports management.
  3. **Timekeeper** — Strictly enforced **1-to-1 active assignment** (1 timekeeper per terminal, 1 terminal per timekeeper); logs Arrivals/Departures (live or delayed), reports/resolves delays, and submits correction requests solely for their assigned terminal.
- **Operating Days & Multi-Trip Legs:**
  - `daily_dispatches` represents a bus's operating day (`bus_id + operating_date`).
  - Child `trips` represent individual directional legs (multiple non-overlapping trips per bus per day supported).
- **Checkpoint Event Rules:**
  - **Origin (#1):** Starts with **Departure** (`Scheduled → Departed`).
  - **Intermediate (#2..#10):** Requires **Arrival** before **Departure** (`Arrived → In Transit`).
  - **Destination (#11):** Ends with **Arrival** (`→ Completed`, no Departure).
  - **Missed-Checkpoint Resilience:** Downstream checkpoints can still log Arrival even if an earlier stop was missed; earlier stops can submit delayed entries (`event_time + recorded_at + delay_reason`).
- **Admin-Configurable Segment ETAs:** `route_segments.estimated_duration_minutes` defaults to `NULL` (durations are never invented). ETAs are computed automatically once configured by an Admin.
- **Security & Realtime Isolation:**
  - Row Level Security (RLS) enabled on all **18 PostgreSQL tables**.
  - `anon` / `authenticated` have `SELECT`-only access strictly on `public.public_tracking_feed`, which is the **only** table in the `supabase_realtime` publication.
  - Custom PHP session authentication (`password_hash`/`password_verify`, session ID regeneration, idle & absolute expiry, `HttpOnly`/`SameSite` cookies) + `X-CSRF-Token` validation on all write requests.

---

## Behavioral Design Patterns (OOP PHP)

### 1. State Pattern (`src/Patterns/State/`)
Governs all legal trip lifecycle transitions across **7 concrete state classes** implementing `TripStateInterface`:
- `ScheduledState`, `DepartedState`, `InTransitState`, `ArrivedState`, `DelayedState`, `CompletedState`, `CancelledState`
- Coordinated via `TripStateContext` and `TripStateFactory`.

```mermaid
stateDiagram-v2
    [*] --> Scheduled
    Scheduled --> Departed : Origin Departure (#1)
    Scheduled --> Arrived : Downstream Arrival (if origin missed)
    Scheduled --> Delayed : Delay Reported
    Scheduled --> Cancelled : Cancelled (with reason)
    Departed --> Arrived : Intermediate Arrival (#2..#10)
    Departed --> Completed : Destination Arrival (#11)
    Departed --> Delayed : Delay Reported
    Departed --> Cancelled : Cancelled
    Arrived --> InTransit : Intermediate Departure
    Arrived --> Arrived : Downstream Arrival (if departure missed)
    Arrived --> Completed : Destination Arrival (#11)
    Arrived --> Delayed : Delay Reported
    Arrived --> Cancelled : Cancelled
    InTransit --> Arrived : Next Stop Arrival
    InTransit --> Completed : Destination Arrival (#11)
    InTransit --> Delayed : Delay Reported
    InTransit --> Cancelled : Cancelled
    Delayed --> Departed : Origin Departure
    Delayed --> Arrived : Checkpoint Arrival
    Delayed --> InTransit : Intermediate Departure / Delay Resolved
    Delayed --> Completed : Destination Arrival (#11)
    Delayed --> Cancelled : Cancelled
    Completed --> [*]
    Cancelled --> [*]
```

### 2. Observer Pattern (`src/Patterns/Observer/`)
Decouples tracking mutations from downstream live updates and audit trails:
- `TrackingSubject` manages `attach()`, `detach()`, and `notify(TrackingEvent)`.
- `PublicTrackingObserver` (`implements TrackingObserverInterface`) recalculates checkpoint `eta_snapshot` via `EtaCalculator` and upserts `public.public_tracking_feed` → triggering **Supabase Realtime** updates to commuters and Admin refresh signals.
- `AdminDashboardObserver` (`implements TrackingObserverInterface`) appends structured operational audit entries to `public.activity_logs`.

```mermaid
flowchart LR
    TS["TrackingService / CorrectionService / DelayReportService / TripService"] --> SUB["TrackingSubject::notify(TrackingEvent)"]
    SUB --> PTO["PublicTrackingObserver"]
    SUB --> ADO["AdminDashboardObserver"]
    PTO --> PTF["public.public_tracking_feed"]
    PTF --> RT["Supabase Realtime"]
    RT --> PUB["Public Commuter UI (direct live update)"]
    RT --> ADM["Admin Console (refreshes via authenticated PHP REST API)"]
    ADO --> LOG["public.activity_logs"]
```

---

## Project Structure

```text
├── database/
│   ├── migrations/
│   │   ├── 001_create_core_schema.sql
│   │   └── 002_configure_rls_and_realtime.sql
│   └── seeds/
│       └── 001_seed_initial_routes.sql
├── docs/
│   └── postman_collection.json
├── public/
│   ├── index.html                  # Public Commuter Live Tracker (No login)
│   ├── login.html                  # Staff Sign In (Admin & Timekeeper)
│   ├── timekeeper.html             # Timekeeper Terminal Console (1-to-1 scoped)
│   ├── admin.html                  # Admin Dispatch, Fleet & Governance Console
│   ├── api/
│   │   ├── .htaccess               # Apache rewrite -> index.php
│   │   └── index.php               # REST API Front Controller (/api/v1/...)
│   └── assets/
│       ├── css/app.css
│       └── js/{api,realtime,public,login,timekeeper,admin,admin-ops}.js
├── scripts/
│   └── create_admin.php            # CLI-only Admin account bootstrapper
├── src/
│   ├── .htaccess                   # Denies direct HTTP access to backend code
│   ├── Auth/                       # SessionManager, AuthContext
│   ├── Config/                     # Database (PDO pdo_pgsql)
│   ├── Controllers/                # 14 REST Controllers
│   ├── Core/                       # Autoloader, Env, Router, Request, Response, Validator, PgHelper, ErrorHandler
│   ├── Middleware/                 # AuthMiddleware (Auth, Role, CSRF)
│   ├── Patterns/                   # State/ (11 files) & Observer/ (5 files)
│   ├── Repositories/               # 15 PostgreSQL PDO Repositories
│   └── Services/                   # 14 Domain Services + EtaCalculator
├── Dockerfile                      # Production PHP 8.3 + Apache + pdo_pgsql container
├── .dockerignore
├── .env.example
├── .gitignore
└── index.php                       # Redirects root -> public/
```

---

## Local Setup (XAMPP on Windows)

### 1. Enable PostgreSQL PDO in XAMPP
Open `C:\xampp\php\php.ini` and uncomment:
```ini
extension=pdo_pgsql
extension=pgsql
```
Start **Apache** in the XAMPP Control Panel (MySQL is not needed).

### 2. Configure Environment Variables
```powershell
cd C:\xampp\htdocs\davao-mati-bus-tracking
Copy-Item .env.example .env
```
Edit `.env` with your Supabase Session Pooler credentials (`DB_HOST`, `DB_USER`, `DB_PASSWORD`). Never commit `.env`.

### 3. Bootstrap an Initial Admin Account (CLI)
```powershell
C:\xampp\php\php.exe scripts\create_admin.php
```
*(Pass `--reset-if-exists` if resetting an existing Admin password.)*

### 4. Open Locally
- **Public Live Tracker:** `http://localhost/davao-mati-bus-tracking/public/`
- **Staff Login:** `http://localhost/davao-mati-bus-tracking/public/login.html`
- **API Health + DB Ping:** `http://localhost/davao-mati-bus-tracking/public/api/v1/health?db=1`

---

## Testing with Postman

1. Import `docs/postman_collection.json` into Postman.
2. Verify the collection variable `baseUrl` matches your environment (default: `http://localhost/davao-mati-bus-tracking/public/api/v1`).
3. Run **1. Health & Authentication → Login** with your Admin credentials.
   - Postman automatically stores the PHP session cookie (`DMBTS_SESSID`) and captures `csrf_token` into `{{csrfToken}}`.
4. Run requests sequentially across Folders 2–7; creation endpoints automatically save IDs (`{{busId}}`, `{{driverId}}`, `{{dispatchId}}`, `{{tripId}}`, etc.) into collection variables.

---

## Production Deployment (Render or Railway via Docker)

Because this backend uses **Apache + PHP 8.3 + `pdo_pgsql` + stateful PHP sessions**, deploy using Docker on **Render** or **Railway** (do not use Vercel):

1. Push this repository to GitHub.
2. Create a new **Web Service** on [Render](https://render.com) connected to your GitHub repo.
3. Choose **Environment: Docker** (Render automatically detects the root `Dockerfile`).
4. Add these **Environment Variables** in Render:
   - `APP_ENV=production`
   - `APP_DEBUG=false`
   - `APP_TIMEZONE=Asia/Manila`
   - `SUPABASE_URL=https://iuwrdtisexucbxmebepa.supabase.co`
   - `SUPABASE_PUBLISHABLE_KEY=<your_publishable_key>`
   - `MAPTILER_API_KEY=<your_maptiler_key>` (optional; map tiles. Without it the map uses OpenStreetMap tiles)
   - `AUTO_DAILY_SCHEDULE=false` (optional; turns off the automatic daily timetable, which is on by default)
   - `DB_HOST=aws-1-ap-northeast-2.pooler.supabase.com`
   - `DB_PORT=5432`
   - `DB_NAME=postgres`
   - `DB_USER=postgres.iuwrdtisexucbxmebepa`
   - `DB_PASSWORD=<your_supabase_db_password>`
   - `DB_SSLMODE=require`
   - `SESSION_COOKIE_SECURE=true`
   - `SESSION_COOKIE_SAMESITE=Lax`
   - `CORS_ALLOWED_ORIGINS=https://your-service-name.onrender.com`
5. Deploy! Apache automatically binds to Render's `$PORT` and serves `public/` as DocumentRoot.

---

## Team Collaboration Workflow (GitHub)

```powershell
# Always pull latest before coding
git pull origin main

# Create a feature branch
git checkout -b feat/your-task

# Commit & push your branch, then open a Pull Request on GitHub
git add .
git commit -m "Describe your change"
git push -u origin feat/your-task
```
