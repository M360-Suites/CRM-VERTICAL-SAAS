# CRM360 API Documentation

## Base URL
```
http://localhost:3000/api/v1
```

## Authentication
All protected routes require a JWT token via httpOnly cookie. The server automatically handles token storage and retrieval.

**Note:** For cross-origin requests (e.g., from a frontend on a different domain), include `credentials: true` in your fetch/axios config.

**Fallback:** The server also accepts tokens in the Authorization header for backward compatibility:
```
Authorization: Bearer <token>
```

## Endpoints

---

### Auth

#### POST /auth/signup
Register a new user. New users are created as admins and must verify their email before logging in.

**Request Body:**
```json
{
  "email": "string",
  "password": "string",
  "full_name": "string"
}
```

**Response (201):**
```json
{
  "status": true,
  "message": "User registered successfully. Check your email for a verification code.",
  "data": {
    "user": { "id", "email", "display_name", "role", "is_active", "created_at" }
  }
}
```

**Note:** Signup does not set an access token. Login sets an access token even when the email is not verified, with `crm_IV=false`, so the frontend can redirect the user to email verification.

---

#### POST /auth/verify-email
Verify a new user's email with the OTP sent during signup. A successful verification logs the user in.

**Request Body:**
```json
{
  "email": "string",
  "otp": "string"
}
```

**Response (200):**
```json
{
  "status": true,
  "message": "Email verified successfully",
  "data": {
    "user": { "id", "email", "display_name", "avatar_url", "role", "created_at" }
  }
}
```

**Note:** Token is set via cookie automatically.

---

#### POST /auth/resend-verification-email
Resend the signup verification OTP for an unverified account.

**Request Body:**
```json
{
  "email": "string"
}
```

**Response (200):**
```json
{
  "status": true,
  "message": "Verification code sent to your email"
}
```

**Response (429):**
```json
{
  "status": false,
  "message": "Too many verification codes requested. Please try again later."
}
```

---

#### GET /auth/google
Get Google OAuth authorization URL for social login.

**Response (200):**
```json
{
  "status": true,
  "message": "Auth URL generated successfully",
  "data": {
    "url": "https://accounts.google.com/oauth2/..."
  }
}
```

---

#### GET /auth/google/callback
Handle Google OAuth callback. Redirects to frontend with token.

---

#### POST /auth/login
Login with email and password. The server sets the access token cookie after valid credentials even if the email is not verified. For unverified users, `crm_IV=false` is set and the frontend should redirect to email verification.

**Request Body:**
```json
{
  "email": "string",
  "password": "string"
}
```

**Response (200):**
```json
{
  "status": true,
  "message": "Login successful",
  "data": {
    "user": { "id", "email", "display_name", "avatar_url", "role", "organization_id", "is_verified", "created_at" }
  }
}
```

**Note:** Token is set via httpOnly `crm_AT` cookie automatically. Verification state is exposed via `crm_IV`.

---

#### GET /auth/me
Get current user profile, with their organization. **Requires auth.**

**Response (200):**
```json
{
  "status": true,
  "message": "User profile retrieved successfully",
  "data": {
    "id": "…",
    "email": "ada@acme.com",
    "display_name": "Ada",
    "avatar_url": null,
    "role": "admin",
    "organization_id": "…",
    "organization": {
      "id": "…",
      "name": "Acme",
      "slug": "acme",
      "owner_id": "…",
      "is_active": true,
      "assignment_mode": "auto",
      "created_at": "2026-11-01T10:00:00.000Z",
      "updated_at": "2026-11-01T10:00:00.000Z"
    },
    "created_at": "2026-11-01T10:00:00.000Z"
  }
}
```

`organization` never includes API keys (use `/org-settings/api-keys`). `PATCH /auth/me` returns the same shape.

---

#### PATCH /auth/me
Update current user profile. **Requires auth.**

**Request Body:**
```json
{
  "display_name": "string",
  "avatar_url": "string"
}
```

---

#### POST /auth/forgot-password
Request a password reset OTP. An OTP code is sent to the user's email.

**Request Body:**
```json
{
  "email": "string"
}
```

**Response (200):**
```json
{
  "success": true,
  "data": {
    "message": "OTP sent to your email"
  }
}
```

---

#### POST /auth/verify-otp
Verify the OTP code sent to the user's email.

**Request Body:**
```json
{
  "email": "string",
  "otp": "string"
}
```

**Response (200):**
```json
{
  "success": true,
  "data": {
    "message": "OTP verified successfully"
  }
}
```

---

#### POST /auth/reset-password
Reset the user's password after OTP verification.

**Request Body:**
```json
{
  "resetToken": "string",
  "newPassword": "string"
}
```

**Response (200):**
```json
{
  "success": true,
  "data": {
    "message": "Password reset successfully"
  }
}
```

---

#### POST /auth/logout
Logout and clear the auth cookie. **Requires auth.**

**Response (200):**
```json
{
  "status": true,
  "message": "Logged out successfully"
}
```

---

### Users (Admin Only)

All user routes require admin role.

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | /users | List all users |
| GET | /users/:id | Get user by ID |
| POST | /users | Create user |
| DELETE | /users/:id | Deactivate user |
| DELETE | /users/:id/permanent | Permanently delete staff member (optional `reassign_to` user ID in body or query; their records are reassigned to that user, or to the requesting admin) |
| GET | /users/:id/role | Get user role |
| POST | /users/:id/role | Assign role to user |
| DELETE | /users/:id/role | Remove user role |

#### GET /users
Query parameters:
- `page` (default: 1)
- `limit` (default: 20)
- `search` - Search by email or name

**Response:**
```json
{
  "success": true,
  "data": [...],
  "total": 10,
  "page": 1,
  "limit": 20,
  "total_pages": 1
}
```

---

#### POST /users
Create a new user.

**Request Body:**
```json
{
  "email": "string",
  "password": "string",
  "display_name": "string",
  "role": "admin | sales_manager | sales_rep | viewer"
}
```

---

#### POST /users/:id/role
Assign a role to a user.

**Request Body:**
```json
{
  "role": "admin | sales_manager | sales_rep | viewer"
}
```

**Response:**
```json
{
  "status": true,
  "message": "Role assigned successfully",
  "data": {
    "user_id": "string",
    "role": "string",
    "assigned_at": "datetime"
  }
}
```

---

### Contacts

All contact routes require authentication.

| Method | Endpoint | Description | Access |
|--------|----------|-------------|--------|
| GET | /contacts | List contacts | All roles |
| GET | /contacts/:id | Get contact | All roles |
| POST | /contacts | Create contact | admin, sales_manager, sales_rep |
| PATCH | /contacts/:id | Update contact | admin, sales_manager, sales_rep |
| DELETE | /contacts/:id | Delete contact | admin, sales_manager |
| POST | /contacts/bulk-delete | Delete many contacts | admin, sales_manager |
| GET | /contacts/export | Export contacts | admin, sales_manager |
| POST | /contacts/bulk-import | Bulk import | admin, sales_manager, sales_rep |
| GET | /contacts/:id/activities | Get activities | All roles |
| GET | /contacts/:id/deals | Get deals | All roles |
| GET | /contacts/:id/tasks | Get tasks | All roles |

#### GET /contacts
Query parameters:
- `page` (default: 1)
- `limit` (default: 20)
- `search` - Search by name, email, phone
- `company_id` - Filter by company
- `owner_id` - Filter by owner
- `temperature` - Filter by temperature (hot, warm, cold)
- `tags` - Filter by tags (comma-separated)

**Response:**
```json
{
  "status": true,
  "message": "Contacts retrieved successfully",
  "data": [...],
  "total": 100,
  "page": 1,
  "limit": 20,
  "total_pages": 5
}
```

---

#### POST /contacts
**Request Body:**
```json
{
  "first_name": "string",
  "last_name": "string",
  "email": "string",
  "phone": "string",
  "role_title": "string",
  "company_id": "string",
  "temperature": "hot | warm | cold",
  "tags": ["string"]
}
```

---

#### GET /contacts/export
Export contacts as CSV or JSON. **Requires admin or sales_manager role.**

Query parameters:
- `format` - Export format: `csv` (default) or `json`

**Response:** Downloads a file with all contacts.

CSV columns:
```
first_name, last_name, email, phone, role_title, company, industry, website, temperature, tags, owner_email, owner_name, last_contacted_at, created_at
```

---

#### POST /contacts/bulk-delete
Delete up to 1000 contacts in one request.

**Request Body:**
```json
{ "ids": ["6730…", "6731…"] }
```

**Response (200):**
```json
{
  "status": true,
  "message": "2 contacts deleted",
  "data": { "deleted": 2, "deleted_ids": ["6730…", "6731…"], "not_found_ids": [] }
}
```

IDs that aren't contacts in your organization (for example, already deleted by someone else) are skipped and listed in `not_found_ids`; the rest are still deleted. `400` if `ids` is missing, empty, longer than 1000, or contains a malformed ID (nothing is deleted then).

---

#### POST /contacts/bulk-import
Import multiple contacts from a CSV file.

**Request:** `multipart/form-data`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| file | CSV file | Yes | CSV containing `first_name` and `last_name` columns. |

CSV columns:
```csv
first_name,last_name,email,phone,role_title,company_id,temperature,tags
Jane,Smith,jane@example.com,+1234567890,VP Sales,64f...,hot,lead;enterprise
```

--- 

### Companies

All company routes require authentication.

| Method | Endpoint | Description | Access |
|--------|----------|-------------|--------|
| GET | /companies | List companies | All roles |
| GET | /companies/export | Export companies | admin, sales_manager |
| POST | /companies/bulk-import | Bulk import companies | admin, sales_manager, sales_rep |
| GET | /companies/:id | Get company | All roles |
| POST | /companies | Create company | admin, sales_manager, sales_rep |
| PATCH | /companies/:id | Update company | admin, sales_manager, sales_rep |
| DELETE | /companies/:id | Delete company | admin, sales_manager |
| GET | /companies/:id/contacts | Get company contacts | All roles |
| GET | /companies/:id/deals | Get company deals | All roles |
| GET | /companies/:id/stats | Get company stats | All roles |

#### GET /companies
Query parameters:
- `page` (default: 1)
- `limit` (default: 20)
- `search` - Search by name, industry, website
- `owner_id` - Filter by owner
- `industry` - Filter by industry

**Response:**
```json
{
  "status": true,
  "message": "Companies retrieved successfully",
  "data": [
    {
      "_id": "string",
      "name": "string",
      "industry": "string",
      "website": "string",
      "email": "string",
      "phone": "string",
      "address": "string",
      "contact_person": "string",
      "notes": "string",
      "owner_id": { "email": "string", "display_name": "string" },
      "created_at": "datetime",
      "updated_at": "datetime",
      "stats": {
        "contact_count": 0,
        "deal_count": 0,
        "pipeline_value": 0,
        "won_revenue": 0
      }
    }
  ],
  "total": 50,
  "page": 1,
  "limit": 20,
  "total_pages": 3
}
```

Each company returned by `GET /companies`, `GET /companies/:id`, `POST /companies`, and `PATCH /companies/:id` includes `stats`, so clients do not need to call `/companies/:id/contacts`, `/companies/:id/deals`, or `/companies/:id/stats` just to show company summary counts.

---

#### POST /companies
**Request Body:**
```json
{
  "name": "string",
  "industry": "string",
  "website": "string",
  "notes": "string",
  "contact_person": "string",
  "email": "string",
  "phone": "string",
  "address": "string"
}
```

---

#### PATCH /companies/:id
**Request Body:**
```json
{
  "name": "string",
  "industry": "string",
  "website": "string",
  "notes": "string",
  "contact_person": "string",
  "email": "string",
  "phone": "string",
  "address": "string"
}

```

---

#### GET /companies/export
Export companies as CSV or JSON. **Requires admin or sales_manager role.**

Query parameters:
- `format` - Export format: `csv` (default) or `json`

**Response:** Downloads a file with all companies.

CSV columns:
```
name, industry, website, email, phone, address, contact_person, notes, owner_email, owner_name, created_at
```

---

#### POST /companies/bulk-import
Import multiple companies from a CSV file.

**Request:** `multipart/form-data`

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| file | CSV file | Yes | CSV containing a `name` column. |

CSV columns:
```csv
name,industry,website,email,phone,address,contact_person,notes
Acme Inc,Manufacturing,https://acme.example,hello@acme.example,+1234567890,123 Main St,Jane Smith,Priority account
```

---

### Tasks

All task routes require authentication.

| Method | Endpoint | Description | Access |
|--------|----------|-------------|--------|
| GET | /tasks | List tasks | All roles |
| GET | /tasks/my | Get my tasks | All roles |
| GET | /tasks/upcoming | Get upcoming tasks | All roles |
| GET | /tasks/:id | Get task | All roles |
| POST | /tasks | Create task | admin, sales_manager, sales_rep |
| PATCH | /tasks/:id | Update task | admin, sales_manager, sales_rep |
| DELETE | /tasks/:id | Delete task | admin, sales_manager |
| POST | /tasks/:id/complete | Complete task | admin, sales_manager, sales_rep |

#### GET /tasks
Query parameters:
- `page` (default: 1)
- `limit` (default: 20)
- `search` - Search by title, description
- `status` - Filter by status (pending, in_progress, completed, cancelled)
- `priority` - Filter by priority (low, medium, high, urgent)
- `type` - Filter by type (task, meeting, call, follow_up)
- `owner_id` - Filter by owner
- `assignee_id` - Filter by assignee
- `contact_id` - Filter by contact
- `deal_id` - Filter by deal

---

#### POST /tasks
**Request Body:**
```json
{
  "title": "string",
  "type": "task | meeting | call | follow_up",
  "priority": "low | medium | high | urgent",
  "status": "pending | in_progress | completed | cancelled",
  "description": "string",
  "due_at": "datetime",
  "duration_minutes": "number",
  "location": "string",
  "meeting_url": "string",
  "contact_id": "string",
  "deal_id": "string",
  "company_id": "string",
  "assignees": ["user_id"]
}
```

---

### Pipeline

All pipeline routes require authentication and are available under `/pipeline`.

| Method | Endpoint | Description | Access |
|--------|----------|-------------|--------|
| GET | /pipeline | Get stages with grouped deals and team members | All roles |
| GET | /pipeline/stages | Get all pipeline stages in order | All roles |
| GET | /pipeline/deals | Get all pipeline deals | All roles |
| POST | /pipeline/deals | Create a deal | admin, sales_manager, sales_rep |
| PATCH | /pipeline/deals/:dealId | Update a deal | admin, sales_manager, sales_rep |
| PATCH | /pipeline/deals/:dealId/stage | Move a deal to another stage | admin, sales_manager, sales_rep |
| DELETE | /pipeline/deals/:dealId | Delete a deal | admin, sales_manager |
| GET | /pipeline/team-members | Get assignable team members | All roles |
| GET | /pipeline/stage-assignees | Get stage assignments | All roles |
| POST | /pipeline/stages/:stageId/assignees | Assign team member to stage | admin, sales_manager |
| DELETE | /pipeline/stages/:stageId/assignees/:userId | Remove team member from stage | admin, sales_manager |
| GET | /pipeline/deals/:dealId/activities | Get deal activity history | All roles |
| POST | /pipeline/stages | Create a stage | admin, sales_manager |
| PATCH | /pipeline/stages/:stageId | Update a stage | admin, sales_manager |
| DELETE | /pipeline/stages/:stageId | Delete a stage | admin, sales_manager |

#### GET /pipeline
**Response:**
```json
{
  "status": true,
  "message": "Pipeline retrieved successfully",
  "data": {
    "stages": [
      {
        "id": "stage_id",
        "name": "Qualified",
        "total_deals": 0,
        "total_value": 0,
        "position": 2,
        "is_won": false,
        "is_lost": false,
        "assignees": [
          {
            "id": "user_id",
            "email": "sales@example.com",
            "name": "Sales Rep",
            "display_name": "Sales Rep"
          }
        ],
        "deals": []
      }
    ],
    "team_members": []
  }
}
```

#### POST /pipeline/deals
**Request Body:**
```json
{
  "title": "New deal",
  "value": 10000,
  "source": "LinkedIn",
  "industry": "Finance",
  "stage_id": "stage_id",
  "contact": { "full_name": "Ada Lovelace", "email": "ada@example.com" }
}
```

If `stage_id` is missing, the deal is placed in the first stage.

**Linking the person (needed for automations):** send `contact_id` for an existing contact, or `contact`
(`first_name`, `last_name` or `full_name`, `email`, `phone`). A contact with the same email/phone is reused,
otherwise a new one is created. Automations that email "the deal's contact" only send when the deal has a
contact with an email. `PATCH /pipeline/deals/:dealId` accepts the same fields (`contact_id: null` unlinks).
`POST /deals` accepts `contact` too, and without `stage_id` puts the deal in the first stage of the default pipeline.

The response includes `automations: { queued, skipped }`; each skipped entry is the reason
(e.g. `"Deal has no contact email"`). Past runs and their skip reasons are listed at `GET /email-triggers/runs`.

#### PATCH /pipeline/deals/:dealId/stage
**Request Body:**
```json
{
  "stage_id": "new_stage_id"
}
```

This creates a `stage_change` activity.

#### POST /pipeline/stages/:stageId/assignees
**Request Body:**
```json
{
  "user_id": "user_id"
}
```

**Response (201):**
```json
{
  "status": true,
  "message": "Team member assigned to stage successfully",
  "data": {
    "stage_id": "stage_id",
    "user_id": "user_id",
    "user": {
      "id": "user_id",
      "email": "user@example.com",
      "name": "User Name",
      "display_name": "User Name"
    },
    "assignees": [
      {
        "id": "user_id",
        "email": "user@example.com",
        "name": "User Name",
        "display_name": "User Name"
      }
    ]
  }
}
```

#### DELETE /pipeline/stages/:stageId/assignees/:userId
**Response (200):**
```json
{
  "status": true,
  "message": "Team member removed from stage successfully",
  "data": {
    "stage_id": "stage_id",
    "removed_user_id": "user_id",
    "assignees": []
  }
}
```

---

### Analytics

All analytics routes require authentication. `GET /analytics` also accepts optional `from` and `to` query parameters.

| Method | Endpoint | Description | Access |
|--------|----------|-------------|--------|
| GET | /analytics | Get complete analytics board data | All roles |
| GET | /analytics/summary | Get top analytics numbers | All roles |
| GET | /analytics/pipeline-by-stage | Get deal count and value by stage | All roles |
| GET | /analytics/lead-sources | Get lead/source counts | All roles |
| GET | /analytics/team-productivity | Get task performance by team member | All roles |
| GET | /analytics/task-summary | Get total task numbers | All roles |

#### GET /analytics
**Response:**
```json
{
  "summary": {},
  "pipeline_by_stage": [],
  "lead_sources": [],
  "team_productivity": [],
  "task_summary": {}
}
```

---

### Reports

All report routes require authentication.

| Method | Endpoint | Description | Access |
|--------|----------|-------------|--------|
| GET | /reports | Get complete reports page data | All roles |
| GET | /reports/summary | Get report summary numbers | All roles |
| GET | /reports/pipeline-by-stage | Get deal count and value by stage | All roles |
| GET | /reports/deal-source-mix | Get deal source mix | All roles |
| GET | /reports/contact-temperature | Get contact temperature counts | All roles |
| GET | /reports/export | Export report data as CSV | admin, sales_manager |

#### GET /reports
**Response:**
```json
{
  "summary": {},
  "pipeline_by_stage": [],
  "deal_source_mix": [],
  "contact_temperature": []
}
```

---

### AI Email Writer

All AI writer routes require authentication.

| Method | Endpoint | Description | Access |
|--------|----------|-------------|--------|
| POST | /ai/email/generate | Generate a CRM-aware email draft | admin, sales_manager, sales_rep |
| POST | /ai/email/send | Send a finalized email draft | admin, sales_manager, sales_rep |

#### POST /ai/email/generate
Generates an email subject and plain-text body. Optional `contact_id` and `deal_id` values are used only when they belong to the current user's organization.

**Request Body:**
```json
{
  "contact_id": "string",
  "deal_id": "string",
  "tone": "friendly | professional | follow_up | cold_outreach | thank_you",
  "length": "short | medium | detailed",
  "additional_notes": "string"
}
```

Defaults: `tone` is `professional` and `length` is `medium`.

Validation limits:
- `additional_notes`: maximum 1200 characters

Compatibility fields still accepted for older clients:
- `purpose`: `cold_outreach`, `follow_up`, `proposal`, `thank_you`, `meeting_request`, `re_engagement`
- `company_id`, `recipient_name`, `sender_name`, `key_points`, `custom_instructions`, `subject`

**Response (200):**
```json
{
  "status": true,
  "message": "Email generated successfully",
  "data": {
    "subject": "string",
    "body": "string"
  }
}
```

**Errors:**
- `400` for invalid enum values, invalid IDs, or malformed compatibility fields
- `404` when a provided contact, company, or deal is not found in the organization

---

#### POST /ai/email/send
Sends the final edited draft from the authenticated user's connected Google account. `to` is required. When `contact_id` is provided, the contact must belong to the current organization and have a valid email address. If `deal_id` is provided, an email activity is linked to that deal. Optional attachments can be uploaded with `multipart/form-data`.

Users must connect or reconnect Google through `/email/auth` so the app has Gmail send permission.

**Request Body:**
```json
{
  "contact_id": "string",
  "deal_id": "string",
  "to": ["person@example.com"],
  "subject": "string",
  "body": "string"
}
```

`to` can be a string, an array of strings, or an array of `{ "address": "string", "name": "string" }` objects.
For `multipart/form-data`, `to` can be a single email string, repeated fields, or a JSON string array.

Optional upload field:
- `attachments`: multiple files

Allowed attachment types: PDF, DOC, DOCX, TXT, CSV.
Limits: maximum 10 files, 10MB per file, 20MB total.

**Response (200):**
```json
{
  "status": true,
  "message": "Email sent successfully",
  "data": {
    "subject": "string",
    "from": { "address": "user@gmail.com", "name": "User Name" },
    "recipients": [{ "address": "person@example.com", "name": "Person" }],
    "attachments": [{ "filename": "proposal.pdf", "mime_type": "application/pdf", "size": 12345 }],
    "gmail_message_id": "string",
    "thread_id": "string",
    "sent_at": "datetime"
  }
}
```

**Side effects:**
- creates an `email` activity
- updates `last_contacted_at` when sending to a selected contact

**Errors:**
- `400` for missing to/subject/body, invalid recipients, invalid IDs, invalid attachments, or a contact without email
- `400` when Google is not connected
- `403` when the connected Google account needs to be reconnected for send permission
- `404` when a provided contact or deal is not found in the organization

---

### Folders

All folder routes require authentication.

| Method | Endpoint | Description | Access |
|--------|----------|-------------|--------|
| GET | /folders | Get all folders | All roles |
| POST | /folders | Create a folder | admin, sales_manager, sales_rep |
| PATCH | /folders/:folderId | Edit folder name/description | admin, sales_manager, sales_rep |
| DELETE | /folders/:folderId | Delete folder and documents inside it | admin, sales_manager |
| GET | /folders/:folderId/documents | Get documents inside a folder | All roles |
| POST | /folders/:folderId/documents | Upload documents into folder | admin, sales_manager, sales_rep |

Folder responses include `last_modified_by` with the last user's `_id`, `email`, and `display_name`. Creating/editing a folder, uploading documents into it, editing a document in it, or deleting a document from it updates this value.

#### POST /folders
**Request Body:**
```json
{
  "name": "Contracts",
  "description": "Client contract documents"
}
```

#### PATCH /folders/:folderId
**Request Body:**
```json
{
  "name": "Updated Contracts",
  "description": "Updated folder description"
}
```

#### POST /folders/:folderId/documents
Upload one document with `document` or multiple documents with `documents`.

**Form Data:**
```txt
document: file
documents: file[]
```

---

### Documents

All document routes require authentication.

| Method | Endpoint | Description | Access |
|--------|----------|-------------|--------|
| GET | /documents/:documentId/download | Download a document | All roles |
| PATCH | /documents/:documentId | Edit a document | admin, sales_manager, sales_rep |
| DELETE | /documents/:documentId | Delete a document | admin, sales_manager, sales_rep |

#### PATCH /documents/:documentId
**Request Body:**
```json
{
  "name": "Updated document name.pdf",
  "notes": "Updated notes",
  "tags": ["contract", "client"],
  "folder_id": "folder_id"
}
```

---

### Default Pipeline Stages

When the server starts, a default pipeline with the following stages is automatically created:

| Order | Name | Description |
|-------|------|-------------|
| 1 | Lead | Initial lead stage |
| 2 | Qualified | Lead has been qualified |
| 3 | Proposal | Proposal sent |
| 4 | Negotiation | In negotiation phase |
| 5 | Won | Deal won |
| 6 | Lost | Deal lost |

Each stage can have assignees assigned to it to track who is responsible for deals at that stage.

---

### Activities

All activity routes require authentication.

| Method | Endpoint | Description | Access |
|--------|----------|-------------|--------|
| GET | /activities | List activities | All roles |
| GET | /activities/:id | Get activity | All roles |

---

### Revenue Engine

Ad spend in, revenue out. One page with 4 tabs; every endpoint below is org-scoped and requires authentication unless marked public. The first call for an organization seeds its 6 connectors and 5 KPI targets.

**Access:** read = all roles · manage = admin, sales_manager

| Tab | Method | Endpoint | Description | Access |
|-----|--------|----------|-------------|--------|
| CRO Dashboard | GET | /revops/overview?from&to | Spend, revenue, ROAS, CAC, win rate, cycle days, impressions, clicks, CPC, cost per lead, `by_platform` (spend vs won revenue, credited to the platform the lead was routed from), `targets` | read |
| CRO Dashboard | GET | /revops/targets | KPI targets (`ad_cost`, `revenue`, `roas`, `cac`, `cycle_days`) | read |
| CRO Dashboard | PUT | /revops/targets/:key | `{ target_value, label?, unit? }` | manage |
| Ad Connectors | GET | /revops/connectors | Cards: status, last sync, campaigns, tracked spend, `connect_via` (`oauth` for Google Ads, else `manual`) | read |
| Ad Connectors | PATCH | /revops/connectors/:id/status | `{ status: connected \| disconnected \| error }` — not allowed for Google Ads | manage |
| Ad Connectors | GET | /integrations/google-ads/status · /auth · /accounts | Google Ads OAuth connect flow | read / manage |
| Ad Connectors | POST | /integrations/google-ads/accounts/select · /sync | Pick ad account (starts 30-day backfill) · re-sync now | manage |
| Ad Connectors | DELETE | /integrations/google-ads | Disconnect, keep history | admin |
| Cost Intelligence | GET | /revops/costs?from&to&platform | CPC, CTR, CPM, cost per conversion by platform, campaign and day | read |
| Cost Intelligence | GET | /revops/campaigns?page&limit&platform&from&to | Spend ledger with CPC per row | read |
| Cost Intelligence | POST | /revops/campaigns | Log spend `{ platform, name, stat_date, spend, impressions, clicks, adset_id?, creative_id? }` — same day re-logs overwrite | manage |
| Cost Intelligence | DELETE | /revops/campaigns/:id | Delete a spend row | manage |
| Instant Routing | GET | /revops/routed-leads?limit | Recently auto-routed leads: score, rule, owner, routed time | read |
| Instant Routing | GET / POST | /revops/routing-rules | List (by priority) / create `{ name, priority, region?, tier?, platform?, min_intent_score, assignee_id? }` | read / manage |
| Instant Routing | PATCH / DELETE | /revops/routing-rules/:id | Update (incl. `is_active` to pause) / delete | manage |
| Instant Routing | POST | /revops/routing-rules/simulate | `{ region, tier, intent_score, platform }` → matched rule, assignee, outcome text | read |
| Instant Routing | GET | /revops/reps | Assignee picker (active admins, managers, reps) | read |

**Lead routing is automatic.** Every lead captured on `POST /public/leads/inbound` is scored, matched against routing rules (lowest priority number first; region, tier, platform and minimum score must all match), assigned to the rule's rep or the least-loaded rep, and the owner is notified. Optional lead fields that drive this: `intent_score` (0–100), `region`, `tier`, `platform`, `utm_source`, `utm_medium`, `gclid`, `fbclid`, `li_fat_id`, `ttclid`.

#### POST /public/ingest/ad-events (public, server-to-server)

Header `x-ingest-secret: <organization sk_live_ secret key>`.

```json
{
  "events": [
    { "platform": "meta", "campaign_id": "123", "adset_id": "", "creative_id": "", "name": "Retargeting", "date": "2026-10-01", "spend": 50, "impressions": 500, "clicks": 5, "currency": "USD" }
  ]
}
```

Max 500 events. Upserts on (platform, campaign_id, adset_id, creative_id, date) — re-sending a batch never duplicates spend. `401` bad secret · `400 { issues: [{ path, message }] }` · `200 { status: true, data: { ingested, spend, platforms } }`.

---

### Email Templates

Emails built in the template canvas, used by triggers and broadcasts. `html` is what gets sent; `design` is the editor's own JSON, stored as-is so the canvas can reload it.

**Access:** read = all roles · manage = admin only

| Method | Endpoint | Description | Access |
|--------|----------|-------------|--------|
| GET | /email-templates?search&category&page&limit | List newest first. Items include `category` and `design` (for card previews) but not `html`. `category` is comma-separated (`welcome,newsletter`), matches any; unknown value → `400` | read |
| GET | /email-templates/categories | Sidebar counts: `{ categories: [{ value, label, count }], uncategorized }` | read |
| POST | /email-templates | `{ name, subject, html, preview_text?, category?, design? }` — `category` ∈ `sales`, `welcome`, `promo`, `newsletter`, `new_sales_alert`, `price_discount` (else `400`); PATCH `category: null` clears it | manage |
| GET | /email-templates/variables | Merge tags for the variable picker: `[{ key, label, sample, tag }]` | read |
| POST | /email-templates/preview | `{ subject, html }` → rendered with sample data (for unsaved canvas content) | read |
| GET / PATCH / DELETE | /email-templates/:id | Get with html + design / update / delete (`409` while a trigger uses it) | read / manage |
| POST | /email-templates/:id/duplicate | Copy as "… (copy)", category included | manage |
| POST | /email-templates/:id/test | Send to yourself with sample data | manage |

**Merge tags:** `{{contact.first_name}}`, `{{contact.last_name}}`, `{{contact.full_name}}`, `{{contact.email}}`, `{{contact.phone}}`, `{{contact.role_title}}`, `{{company.name}}`, `{{deal.title}}`, `{{deal.value}}`, `{{deal.currency}}`, `{{stage.name}}`, `{{owner.name}}`, `{{owner.email}}`, `{{organization.name}}`, `{{unsubscribe_url}}`. Add a fallback with a pipe: `{{contact.first_name | there}}`. Values are HTML-escaped. If a template has no `{{unsubscribe_url}}`, an unsubscribe footer is added automatically when emailing contacts.

---

### Email Triggers

User-configured automations: when something happens to a deal, send a template.

**Access:** read = all roles · manage = admin only

| Method | Endpoint | Description | Access |
|--------|----------|-------------|--------|
| GET | /email-triggers/events | Events a trigger can listen for | read |
| GET | /email-triggers?event&stage_id | List triggers with stage, pipeline, template, `sent_count`, `last_fired_at` | read |
| POST | /email-triggers | Create (body below) | manage |
| GET / PATCH / DELETE | /email-triggers/:id | Get / update (`is_active` pauses) / delete (pending sends are skipped) | read / manage |
| GET | /email-triggers/runs?status&deal_id&page&limit | Send history across all triggers | read |
| GET | /email-triggers/:id/runs | Send history for one trigger | read |

```json
{
  "name": "Proposal follow-up",
  "event": "deal.stage_entered",
  "stage_id": "<stage id>",
  "template_id": "<template id>",
  "recipient": "contact",
  "delay_minutes": 1440,
  "min_deal_value": 1000,
  "is_active": true
}
```

- `event`: `deal.stage_entered` (needs `stage_id`) · `deal.created` · `deal.won` · `deal.lost`. Optional `pipeline_id` limits the other events to one pipeline.
- `recipient`: `contact` (the deal's contact; replies go to the deal owner) or `deal_owner` (an internal alert).
- `delay_minutes`: 0 – 129600 (90 days). A delayed stage email is skipped if the deal has left that stage by the time it's due.
- Fires from every way a deal is created or moved: the deals API, pipeline board, bulk stage moves and web-form leads. A deal re-entering the same stage doesn't get the email again.
- Run statuses: `scheduled` → `sending` → `sent` | `skipped` (with reason) | `failed` (with error).

---

### Broadcasts

Bulk email to contacts through Ensend (batches of 250), with per-contact history.

**Access:** read = all roles · manage = admin only

| Method | Endpoint | Description | Access |
|--------|----------|-------------|--------|
| GET | /broadcasts?status&search&page&limit | History with `stats { total, sent, failed, bounced, complained, skipped, opened, clicked, delivered, open_rate, click_rate, click_to_open_rate }` (no `html`/`design`) | read |
| POST | /broadcasts | Create a draft: `{ name, template_id?, subject?, html?, preview_text?, design?, audience? }`. **Only `name` is required**; subject and html are checked at send/test time. With `template_id` the subject, html, preview_text and design are copied from the template | manage |
| POST | /broadcasts/audience/preview | `{ audience }` → `{ count, contacts, external, opted_out, sample: [{ id, name, email, external }] }`. `count` = `contacts` + `external` | read |
| GET / PATCH / DELETE | /broadcasts/:id | Get with html + design / edit (draft or scheduled only, send only changed fields) / delete (drafts only) | read / manage |
| POST | /broadcasts/:id/send | Send now (`202`), or `{ scheduled_at: ISO date-time }` to schedule (`200`). `400` "Add a subject before sending" if content is missing | manage |
| POST | /broadcasts/:id/cancel | Stop a scheduled or sending broadcast; queued recipients are skipped | manage |
| POST | /broadcasts/:id/test | Send a test with sample data. Goes to you, or `{ to: ["colleague@yourco.com"] }` sends to up to 5 **active members of your organization** → `{ ensend_ref, sent_to }`. Contact merge tags use each recipient's own name and email; company, deal and owner tags use sample data | manage |
| GET | /broadcasts/:id/recipients?status&engagement&search&page&limit | Per-recipient status (`external: true` and `contact_id: null` for addresses that aren't contacts): `queued`, `sending`, `sent`, `failed`, `bounced`, `complained`, `skipped`, plus `opened_at`, `open_count`, `clicked_at`, `click_count`. `engagement`: `opened`, `clicked` or `not_opened` (delivered but never opened) | read |
| POST | /email-images | Upload an image for an email (multipart, field `image`; JPEG/PNG/GIF/WebP, max 5 MB) → `201 { url, public_id, width, height, format, bytes }`. `url` is a public Cloudinary https URL for `<img src>`. Not shown on the Documents page and not deletable, so sent emails never lose their images | manage |
| GET | /email-suppressions?reason&search&page&limit | Contacts excluded from email (`reason`: `unsubscribed` / `bounced` / `complained`) → `{ data: [{ contact_id, name, email, reason, suppressed_at }], total, page, limit, total_pages, counts: { unsubscribed, bounced, complained } }` | manage |
| DELETE | /email-suppressions/:contactId | Let the contact receive email again (they asked to rejoin, or a bad address was fixed). `409` if not suppressed | manage |

**Broadcast object** (`data` on single-broadcast responses, items of `data.data` on the list):

```json
{
  "id": "6730…",
  "name": "November newsletter",
  "subject": "What's new",
  "preview_text": null,
  "html": "<p>…</p>",
  "design": { "…": "editor JSON, stored as-is" },
  "template_id": null,
  "audience": { "all": true },
  "status": "draft",
  "scheduled_at": null,
  "started_at": null,
  "completed_at": null,
  "stats": {
    "total": 0, "sent": 0, "failed": 0, "bounced": 0, "complained": 0, "skipped": 0,
    "opened": 0, "clicked": 0, "delivered": 0,
    "open_rate": 0, "click_rate": 0, "click_to_open_rate": 0
  },
  "error": null,
  "created_by": { "id": "…", "display_name": "Ada" },
  "sent_by": null,
  "created_at": "2026-11-12T10:00:00.000Z",
  "updated_at": "2026-11-12T10:00:00.000Z"
}
```

- The ID is **`id`**, never `_id`. `subject`, `html` and `design` are `null` on a fresh draft.
- `html` and `design` are only included by `GET /broadcasts/:id`, `POST /broadcasts` and `PATCH /broadcasts/:id`. List, send, schedule and cancel responses leave them out.
- `design` must be a JSON object (max 500,000 chars as JSON); `null` clears it.
- Every response is wrapped as `{ status: true, message?, data }`; errors are `{ status: false, message, errors? }`. Full schemas are at `/api-docs` (tag *Broadcasts*).

**Open and click tracking:** every broadcast email gets a 1×1 tracking image and its web links are routed through `/public/email/c/…`, which records the click and redirects to the original link (signed, so it can't be used as an open redirect). `mailto:`/`tel:` links, the unsubscribe link and links containing merge tags aren't tracked. Needs `BACKEND_URL` set. `opened` and `clicked` count unique people; a click also counts as an open. Rates are percentages with one decimal: `open_rate` = opened ÷ delivered, `click_rate` = clicked ÷ delivered, `click_to_open_rate` = clicked ÷ opened, where `delivered` = sent − bounced. Opens are an estimate: mail apps that block images undercount, and Apple Mail Privacy Protection pre-loads images, which overcounts. Test sends aren't tracked.

**Audience:** `{ "all": true }`, or filters that must all match: `tags` (any of), `temperature` (`hot`/`warm`/`cold`), `owner_ids`, `company_ids`. `contact_ids` sends to exactly those contacts. Contacts without an email, or who unsubscribed, bounced or complained, are always excluded. Recipients are snapshotted when sending starts; each email address gets one copy.

**External recipients** (people who aren't in the CRM): add `external_recipients` to the audience — an array of email strings or `{ "email", "name" }` objects, up to 10,000. They're sent to on top of the contact audience, or on their own (`{ "external_recipients": ["a@x.com"] }` is a valid audience).

```json
"audience": {
  "tags": ["vip"],
  "external_recipients": ["partner@example.com", { "email": "ada@example.com", "name": "Ada Lovelace" }]
}
```

- Addresses are lowercased and de-duplicated. One invalid address rejects the request with `400` listing the bad ones. Send `[]` to clear the list.
- An address that belongs to a contact is sent as that contact (their merge values and opt-out apply), and only once even if the contact is also in the filtered audience.
- Merge tags for an external recipient: `contact.first_name`/`last_name`/`full_name` come from `name` (first word / the rest), `contact.email` from the address, `organization.name` as usual; other contact, company and deal tags are blank.
- Each external recipient gets their own unsubscribe link. Unsubscribing adds the address to the organization's suppression list (and opts out any contact with that address), so they're left out of every later broadcast.
- Contacts aren't created for external recipients.

**Adding external recipients by hand or from a CSV** (draft or scheduled broadcasts; these add to `audience.external_recipients`, so the frontend doesn't need to resend the whole audience):

| Method | Endpoint | Description |
|--------|----------|-------------|
| POST | /broadcasts/:id/external-recipients | Typed or pasted: `{ "emails": "a@x.com, b@y.com
c@z.com" }` (split on commas, semicolons, spaces, new lines) or `{ "recipients": ["a@x.com", { "email": "b@y.com", "name": "Bea" }] }` |
| POST | /broadcasts/:id/external-recipients/import | CSV upload, multipart field `file` (max 5 MB, 10,000 rows) |
| DELETE | /broadcasts/:id/external-recipients/:email | Remove one address |
| DELETE | /broadcasts/:id/external-recipients | Clear the list |

- Both POSTs add to the list by default; send `mode=replace` (JSON field or form field) to swap it instead.
- Valid addresses are added, and invalid ones are reported back without failing the request. Addresses already on the list are left as they are. Response `data`: `{ added, already_listed, invalid_count, invalid: [{ row?, value }] (first 50), total, broadcast }`, plus `rows` for imports.
- CSV columns: the email column is found by header (`email`, `email_address`, `e_mail`, `mail`, or any header containing "email"); names come from `name`/`full_name`, or `first_name` + `last_name`. Other columns are ignored. A file with only addresses, one per line and no header, works too.
- `400` if nothing valid was given or the list would go over 10,000; `409` once the broadcast is sending or sent. Admin only, like the other broadcast changes.

**Statuses:** `draft` → `scheduled` → `sending` → `sent` | `cancelled` | `failed` (e.g. no eligible recipients).

#### Opt-outs (public)

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | /public/email/unsubscribe?token= | Confirmation page linked from every email |
| POST | /public/email/unsubscribe?token= | Opts the contact — or, for an external recipient, the address — out (also RFC 8058 one-click from Gmail/Yahoo) |

Contacts carry `email_opt_out`, `email_opt_out_reason` (`unsubscribed` / `bounced` / `complained`) and `email_opt_out_at`.

#### Setup

| Env var | Required | Description |
|---------|----------|-------------|
| `ENSEND_SECRET` | yes | Ensend project secret (the server won't start without it) |
| `ENSEND_MAIL` | yes, in production | Verified Ensend sender address. Falls back to a shared Ensend address |
| `ENSEND_NAME` | no | Fallback sender name (the organization's name is used when known) |
| `EMAIL_MAX_SEND_RATE` | no | Emails/second (default 5). A `429` from Ensend pauses sending for a minute and re-queues |
| `EMAIL_DISPATCH_INTERVAL_SECONDS` | no | Queue poll interval (default 30) |
| `BACKEND_URL` | yes | Public API URL, used to build unsubscribe links and open/click tracking |
| `CLOUDINARY_*` | yes | Also used for `/email-images` (stored under `crm/email-images/<organization id>`) |

**Known gap: Ensend bounces and complaints are not recorded yet.** Ensend's public docs don't describe outbound webhooks (event names, payload or signing), so there is no Ensend webhook endpoint. Until there is, only unsubscribes populate the suppression list. All email — system emails, automations and broadcasts — is sent through Ensend.

---

### User Roles

| Role | Permissions |
|------|-------------|
| admin | Full access, manage users & roles |
| sales_manager | Create, edit, delete all contacts |
| sales_rep | Create, edit, delete own contacts |
| viewer | View only |

---

## Error Responses

```json
{
  "status": false,
  "message": "Error message"
}
```

**Common HTTP Status Codes:**
- `401` - Invalid or missing token
- `403` - Insufficient permissions
- `404` - Resource not found
- `400` - Invalid input
- `500` - Server error
