# Routify — Davao–Mati Bus Tracking & Dispatch Management System

**ITPE 130 Final Project (Philippines)**  
A **terminal/checkpoint-based** real-time provincial bus tracking and dispatch management platform covering the official 11-checkpoint **Mati ↔ Davao** corridor — built with **zero-dependency OOP PHP 8.1+**, **Supabase PostgreSQL**, **Supabase Realtime**, and **HTML5 / CSS3 / Vanilla ES Modules JS + Bootstrap 5**.

---

## The Problem

**Who has it:** commuters riding provincial buses on the 168 km Mati ↔ Davao corridor (students, workers, PWDs and seniors heading to Davao City or back home), plus the bus terminals that dispatch those buses.

**What happens today:** there is no way to know where a bus is once it leaves a terminal. Passengers wait at roadside stops and terminals for hours without knowing whether the next bus has already passed, is delayed, or is still in Mati. Dispatchers track buses with paper log books and phone calls, so delays, cancellations and fare information never reach the public.

**Why it matters:** the trip takes 4–5 hours, departures are roughly hourly, and many commuters board at intermediate towns (Lupon, Tagum, Panabo…). Missing a bus or waiting blindly costs hours of travel time, and paper logs make it hard for operators to see delays or prove who recorded what.

**How Routify solves it (without GPS hardware):**
- Terminal **timekeepers** log each bus's arrival and departure at the 11 checkpoints from a phone.
- **Commuters** see every bus on a live map, the time it left each terminal, an arrival estimate for their stop, service advisories, and the fare (with the 20% student/PWD/senior discount) without logging in.
- **Administrators** manage the fleet, drivers, terminals, travel times and timekeepers, review corrections and delays, and get daily reports and a full audit trail. Every day's trips are created automatically from an editable **default timetable** (see **Default timetable** below).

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
  - **Default timetable:** on the Trips page, the **Default timetable** tab lists the departures every day starts from (route, time, bus, driver). At the start of each day, that day's trips are created from it automatically. Admins can still change, cancel or add trips for a single day under **Trips by day**; those changes last only that day, and the next day starts from the default timetable again. Edits to the timetable apply from the next day that hasn't started. A departure can be paused to skip it without deleting it. The first time it is opened, the timetable is filled with a copy of that day's automatic schedule. The table (`timetable_slots`) is created by the app on first use; `database/migrations/003_create_timetable_slots.sql` has the same SQL.
  - **Demo controls:** **Rebuild from available buses** (Default timetable tab) replaces the timetable with up to 10 active buses, each with its own active driver: 5 start in Davao and 5 in Mati, leaving an hour apart from 3:00 AM, and each makes its trip back by 7:00 PM. **Start a new day** (Trips by day) removes today's trips and check-ins and makes today again from the timetable, so every bus is back at its starting terminal and the timekeepers' Departed buttons are active again. The whole day is moved so the first buses leave in a few minutes; buses then move on the real clock as usual (timekeepers log them, and the automatic check-ins fill in stops as their times pass). Trips that would run past midnight are left out, so start before about 1:30 PM for a full day. The next real day starts from the timetable automatically.
  - **Round-trip shifts:** each bus makes **one round trip a day**, with the same driver. When its trip out reaches the last terminal, the trip back is set up automatically: it leaves **1 h 30 min** after the bus arrived (or after its estimated arrival, if it came in early). If another bus already leaves that terminal within the hour, the trip back waits for the next free spot, and later departures are moved back so departures stay an hour apart; every move is written to the Audit Logs. Cancelling a trip out also cancels its trip back. After the trip back, the bus's shift is over and it cannot be scheduled again that day.
  - **Departure window:** a bus can be logged leaving its first terminal from **15 minutes before** its scheduled time, never earlier (departures from a terminal are 1 hour apart). Leaving late is allowed and is shown as "X min late" to timekeepers, admins and commuters.
  - **Intermediate (#2..#10):** Requires **Arrival** before **Departure** (`Arrived → In Transit`).
  - **Destination (#11):** Ends with **Arrival** (`→ Completed`, no Departure).
  - **Missed-Checkpoint Resilience:** Downstream checkpoints can still log Arrival even if an earlier stop was missed; earlier stops can submit delayed entries (`event_time + recorded_at + delay_reason`).
- **Admin-Configurable Segment ETAs:** `route_segments.estimated_duration_minutes` defaults to `NULL` (durations are never invented). ETAs are computed automatically once configured by an Admin.
- **Security & Realtime Isolation:**
  - Row Level Security (RLS) enabled on all **18 PostgreSQL tables**.
  - `anon` / `authenticated` have `SELECT`-only access strictly on `public.public_tracking_feed`, which is the **only** table in the `supabase_realtime` publication.
  - Custom PHP session authentication (`password_hash`/`password_verify`, session ID regeneration, idle & absolute expiry, `HttpOnly`/`SameSite` cookies) + `X-CSRF-Token` validation on all write requests.
  - Brute-force protection: 5 wrong passwords within 15 minutes lock that account for 15 minutes (an admin password reset unlocks it).
  - **Timekeeper sign-up:** anyone can request a timekeeper account on the sign-in page (password or Google), but it stays locked until an admin approves it. Password sign-ups are marked **unverified email**, because nothing proves who typed the address. The first Google sign-in with that address proves it: the sign-up password and any session opened with it stop working. A declined request with an unverified email can be replaced by a new sign-up.
  - **Sign-up limits:** 10 sign-ups an hour per network address and 50 requests waiting for approval at once (`AuthService::MAX_SIGNUPS_PER_ADDRESS`, `MAX_PENDING_SIGNUPS`). The address is the one PHP sees, so behind a hosting proxy many visitors can share one limit. Admins can always create accounts directly.
  - Resetting or changing a password signs the account out everywhere else.
  - Optional **"Remember my username"** PHP cookie (`routify_remember_user`, 30 days, `HttpOnly`, username only, never the password) set by `AuthController::login` and read back by `GET /v1/auth/csrf`.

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

### 3. Decorator Pattern — Structural (`src/Patterns/Decorator/`)
Dynamically layers live delay adjustments onto baseline segment ETAs without modifying base ETA calculation logic:
- `EtaCalculatorInterface` — Component interface.
- `BaseSegmentEtaCalculator` — Concrete Component computing baseline checkpoint ETAs strictly from admin-configured `route_segments.estimated_duration_minutes`.
- `AbstractEtaDecorator` — Base Decorator delegating to a wrapped `EtaCalculatorInterface`.
- `DelayAdjustedEtaDecorator` — Concrete Decorator composed at runtime by `PublicTrackingObserver` and `EtaCalculator` whenever active `delay_reports` exist on a trip, shifting upcoming checkpoint ETAs forward and annotating `delay_applied_minutes`.

### 4. Facade Pattern — Structural (`src/Patterns/Facade/`)
Shields commuter-facing endpoints from coordinating multiple internal repositories and environment config:
- `CommuterTrackingFacadeInterface` & `CommuterTrackingFacade` — Unifies `PublicTrackingFeedRepository`, `RouteRepository`, `AnnouncementRepository`, and public browser `Env` configuration (Supabase Realtime + MapTiler) behind one commuter-safe API used directly by `PublicTrackingController` (zero staff/driver PII exposure).

---

## ITPE 130 Rubric Coverage

| Rubric criterion | Where it is in Routify |
|---|---|
| 1. Project relevance & problem-solving | See **The Problem** above: real Mati–Davao commuters, no GPS needed, live map + ETAs + fares + advisories. |
| 2. Design patterns (2 Behavioral + 2 Structural) | **Behavioral:** **State** (`src/Patterns/State/`, 7 trip states) & **Observer** (`src/Patterns/Observer/`, live feed + audit log). **Structural:** **Decorator** (`src/Patterns/Decorator/`, `BaseSegmentEtaCalculator` + `DelayAdjustedEtaDecorator`) & **Facade** (`src/Patterns/Facade/`, `CommuterTrackingFacade`). Supporting Creational: **Factory** (`TripStateFactory`) & **Singleton** (`Config\Database::getConnection()`). |
| 3. API development | Versioned REST API in `public/api/index.php` using **GET, POST, PUT, PATCH and DELETE** (e.g. `PUT /v1/admin/buses/{id}`, `DELETE /v1/admin/buses/{id}`), consistent JSON envelopes and proper status codes (200/201/401/403/404/409/422/429). Postman collection in `docs/postman_collection.json`. |
| 4. API security | Server-side validation (`Core\Validator`), PDO prepared statements, role middleware (admin / timekeeper / public), CSRF tokens on every write, bcrypt password hashing, login lockout, session fixation protection, no secrets in the browser, Postgres RLS, security headers. |
| 5. Authentication & integration | PHP session login for admins and timekeepers with forced password change and idle/absolute timeouts. Integrations: **Supabase** PostgreSQL + **Supabase Realtime** (live map updates), **Leaflet + OpenStreetMap** maps, Render (Docker) hosting. |
| 6. Server-side & client-side scripting | PHP 8 for all business logic and the API; vanilla JavaScript (ES modules) for the dynamic UI, live updates, client-side form validation and the fare calculator. |
| 7. PHP control structures & functions | Conditionals, `foreach`/`for`/`while` loops, `match`, user-defined functions/methods throughout `src/Services/` (e.g. `DailyScheduleService::scheduleDay()`, `EtaCalculator`, `TripService::assertOriginSpacing()`), built-in string/array/date functions. |
| 8. Functionality & usability | Three working interfaces: public tracker (`index.html`), timekeeper console (`timekeeper.html`), admin console (`admin.html`). |
| Bonus: PHP sessions | `src/Auth/SessionManager.php`: session start, regeneration, CSRF token, idle/absolute expiry, logout. |
| Bonus: PHP cookies | `src/Auth/RememberedUserCookie.php`: "Remember my username" preference cookie on the sign-in page. |

> **Database note:** the course labs use MySQL; Routify uses **PostgreSQL (Supabase)** through the same PHP **PDO** API, so the PHP side (connection, prepared statements, CRUD) is identical. PostgreSQL was chosen because Supabase also provides Realtime for the live map.

---

## Project Structure

```text
├── database/
│   ├── migrations/
│   │   ├── 001_create_core_schema.sql
│   │   ├── 002_configure_rls_and_realtime.sql
│   │   ├── 003_create_timetable_slots.sql              # Applied by the app on first use
│   │   ├── 004_timekeeper_registration_approval.sql    # Applied by the app on first use
│   │   └── 005_signup_email_verification.sql           # Applied by the app on first use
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

**Database migrations:** on a new database, run `001` and `002` from `database/migrations/`, then `database/seeds/001_seed_initial_routes.sql`, in the Supabase SQL editor. The app applies `003`, `004` and `005` itself the first time it needs them; running them by hand is also safe.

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
   - `TIME_RULES=true` (optional; turns on the time rules: departures from a terminal at least 1 hour apart, Departed only from 15 minutes before the scheduled time, and a 1:30 turnaround before the trip back. Off by default, so a bus can be sent off as soon as it is at the terminal)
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
