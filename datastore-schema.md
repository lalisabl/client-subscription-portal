# Manvic Catalyst Datastore Schema

Create these tables **manually** in Zoho Catalyst Datastore (Console → Data Store → Tables).  
Column names must match exactly (case-sensitive where Catalyst requires it).

> Catalyst always adds system columns: `ROWID`, `CREATORID`, `CREATEDTIME`, `MODIFIEDTIME`.

### Type guide (Catalyst)

| Type | Max | When to use |
|---|---|---|
| **Var Char** | 255 (set Max Length) | Short values: names, emails, status — supports Search Index + Default |
| **Text** | 10,000 | Long content: descriptions, addresses, JSON — **no** Search Index / Default |
| **Encrypted text** | 10,000 | Secrets: `password_hash` |
| **Foreign Key** | — | Link to another table’s `ROWID`. Set **Parent Table** + **On Delete** |
| **Boolean** | — | flags |
| **Int** | 10 digits | small integers (frequency, cycles, qty, vat_rate) |
| **BigInt** | 19 digits | money in cents |
| **Date** | — | `YYYY-MM-DD` |
| **DateTime** | — | `YYYY-MM-DD HH:MM:SS` |

**Foreign Key → On Delete (Catalyst only has these two):**

| On Delete | Behaviour |
|---|---|
| **Null** | Parent deleted → this FK cell becomes empty (row kept) |
| **Cascade** | Parent deleted → this child row is deleted too |

**Rule:** Var Char for short fields · Text for long/JSON · Foreign Key for table links · Encrypted text for passwords.

### Create tables in this order (parents first)

1. `clients`
2. `products`
3. `users` (FK → clients)
4. `plans` (FK → products)
5. `subscriptions` (FK → clients, plans)
6. `invoices` (FK → clients, subscriptions)
7. `invoice_line_items` (FK → invoices)
8. `payments` (FK → invoices, subscriptions, clients)
9. `payfast_webhook_events`
10. `activity_log`
11. `settings`
12. `notification_logs`
13. `subscriber_links` (after `plans`)
14. `installer_links`
15. `installers`
16. `consent_records` (after `clients` and `users`)
17. `installer_documents` (after `installers`)
18. `installer_jobs` (after `installers` and `subscriptions`)
19. `promotions`
20. `installer_incentives` (after `installers`)
21. `job_evidence` (after `installer_jobs`)
22. `subscription_addons` (after `subscriptions`)

---

## 1. `clients` _(create first — no FKs)_

| Column | Type | Max / options | Notes |
|---|---|---|---|
| name | Var Char | 150 · Search Index | company / client name |
| contact_person | Var Char | 120 | |
| email | Var Char | 120 · Search Index | |
| phone | Var Char | 40 | |
| vat_number | Var Char | 40 | |
| billing_address | Text | — | long address |
| client_type | Var Char | 40 | `private_home` \| `landlord` \| `body_corporate` \| `apartment_complex` |
| site_name | Var Char | 150 | landlord, body corporate, or apartment complex |
| property_address | Text | — | full site address for those three types |
| unit | Var Char | 40 | unit or stand, when there is one |
| contact_role | Var Char | 80 | contact’s role at the site (owner, trustee, managing agent) |
| subscriber_link_rowid | Var Char | 40 | which subscriber link created this client |
| status | Var Char | 20 · Default `active` | `active` \| `paused` \| `cancelled` |
| created_at | DateTime | — | |

---

## 2. `products` _(no FKs)_

| Column | Type | Max / options | Notes |
|---|---|---|---|
| name | Var Char | 150 · Search Index | |
| description | Text | — | long description |
| active | Boolean | Default `true` | |
| created_at | DateTime | — | |

---

## 3. `users`

| Column | Type | Max / options | Parent table | On Delete | Notes |
|---|---|---|---|---|---|
| email | Var Char | 120 · **IsUnique** · Search Index | — | — | lowercase login email |
| password_hash | Encrypted text | — | — | — | bcrypt hash |
| role | Var Char | 20 | — | — | `admin` \| `staff` \| `client` \| `installer` |
| name | Var Char | 120 | — | — | display name |
| client_rowid | **Foreign Key** | — | **`clients`** | **Null** | only for `role=client`; unlink if client removed |
| status | Var Char | 20 · Default `active` | — | — | `active` \| `disabled` |
| last_login | DateTime | — | — | — | |
| created_at | DateTime | — | — | — | |

**Seed (after create):** with `catalyst serve` running:

```bash
curl -X POST http://localhost:3001/api/auth/seed-admin \
  -H 'Content-Type: application/json' \
  -H "x-internal-secret: $INTERNAL_API_SECRET" \
  -d '{"email":"admin@manvic.co.za","password":"Admin123!","name":"Admin"}'
```

Or insert manually: hash with `node scripts/hash-password.js 'YourPassword'`, then put the `$2a$…` value in `password_hash` (login with the plain password).

---

## 4. `plans`

| Column | Type | Max / options | Parent table | On Delete | Notes |
|---|---|---|---|---|---|
| product_rowid | **Foreign Key** | — | **`products`** | **Cascade** | delete plans when product is deleted |
| name | Var Char | 150 · Search Index | — | — | |
| amount_cents | BigInt | — | — | — | price in cents (ZAR) |
| currency | Var Char | 10 · Default `ZAR` | — | — | |
| frequency | Int | — | — | — | PayFast: `3` monthly … `6` annual |
| cycles | Int | Default `0` | — | — | `0` = indefinite |
| vat_inclusive | Boolean | Default `true` | — | — | |
| features_json | Text | — | — | — | JSON |
| active | Boolean | Default `true` | — | — | |
| paystack_plan_code | Var Char | 80 | — | — | Paystack `PLN_…` (recurring) |
| created_at | DateTime | — | — | — | |

---

## 5. `subscriptions`

| Column | Type | Max / options | Parent table | On Delete | Notes |
|---|---|---|---|---|---|
| client_rowid | **Foreign Key** | Search Index | **`clients`** | **Cascade** | remove subs when client is deleted |
| plan_rowid | **Foreign Key** | — | **`plans`** | **Null** | keep sub history if plan is removed |
| status | Var Char | 20 · Search Index | — | — | `pending` \| `active` \| `paused` \| `cancelled` \| `failed` \| `trial` |
| paystack_authorization_code | Var Char | 80 | — | — | Paystack `AUTH_…` (reusable card) after pay |
| paystack_subscription_code | Var Char | 80 | — | — | Paystack `SUB_…` |
| paystack_email_token | Var Char | 80 | — | — | Paystack email token (enable/disable sub) |
| amount_cents | BigInt | — | — | — | |
| frequency | Int | — | — | — | |
| cycles | Int | Default `0` | — | — | |
| start_date | Date | — | — | — | |
| next_run_date | Date | — | — | — | |
| subscriber_link_rowid | Var Char | 40 | — | — | subscriber link that started this subscription |
| referred_by | Var Char | 150 | — | — | who referred this subscriber |
| distributor | Var Char | 150 | — | — | |
| installation_company | Var Char | 150 | — | — | often the assigned installer company |
| allocation_date | Date | — | — | — | when the install was allocated |
| allocation_status | Var Char | 20 | — | — | `unassigned` \| `assigned` \| `outstanding` \| `completed` |
| promotion_rowid | Var Char | 40 | — | — | applied promotion |
| promotion_name | Var Char | 150 | — | — | name copied when applied |
| created_by | Var Char | 120 | — | — | staff email, or `link:<token>` |
| created_at | DateTime | — | — | — | |
| updated_at | DateTime | — | — | — | |

**Migration:** If you still have a legacy `payfast_token` column, add `paystack_authorization_code`, copy values across in the Catalyst console or Data Store export, then delete `payfast_token`.

---

## 6. `invoices`

| Column | Type | Max / options | Parent table | On Delete | Notes |
|---|---|---|---|---|---|
| invoice_number | Var Char | 40 · **IsUnique** · Search Index | — | — | e.g. `INV-2026-00001` |
| client_rowid | **Foreign Key** | Search Index | **`clients`** | **Null** | keep financial record if client removed |
| subscription_rowid | **Foreign Key** | — | **`subscriptions`** | **Null** | keep invoice if subscription removed |
| issue_date | Date | — | — | — | |
| due_date | Date | — | — | — | |
| status | Var Char | 20 · Search Index | — | — | `draft` \| `sent` \| `paid` \| `overdue` \| `failed` |
| subtotal_cents | BigInt | — | — | — | |
| vat_cents | BigInt | — | — | — | |
| total_cents | BigInt | — | — | — | |
| currency | Var Char | 10 · Default `ZAR` | — | — | |
| pdf_file_id | Var Char | 80 | — | — | optional stored file id |
| payfast_payment_id | Var Char | 80 | — | — | `pf_payment_id` |
| m_payment_id | Var Char | 80 · Search Index | — | — | merchant reference for PayFast |
| paid_at | DateTime | — | — | — | |
| created_at | DateTime | — | — | — | |

---

## 7. `invoice_line_items`

| Column | Type | Max / options | Parent table | On Delete | Notes |
|---|---|---|---|---|---|
| invoice_rowid | **Foreign Key** | Search Index | **`invoices`** | **Cascade** | lines die with invoice |
| description | Text | — | — | — | |
| qty | Int | Default `1` | — | — | |
| unit_amount_cents | BigInt | — | — | — | ex-VAT unit |
| vat_rate | Int | Default `15` | — | — | Catalyst has no Decimal |
| line_total_cents | BigInt | — | — | — | ex-VAT line total |

---

## 8. `payments`

| Column | Type | Max / options | Parent table | On Delete | Notes |
|---|---|---|---|---|---|
| invoice_rowid | **Foreign Key** | Search Index | **`invoices`** | **Cascade** | payments die with invoice |
| subscription_rowid | **Foreign Key** | — | **`subscriptions`** | **Null** | keep payment if sub removed |
| client_rowid | **Foreign Key** | Search Index | **`clients`** | **Null** | keep payment history |
| payfast_payment_id | Var Char | 80 | — | — | |
| m_payment_id | Var Char | 80 · Search Index | — | — | |
| amount_cents | BigInt | — | — | — | |
| status | Var Char | 20 | — | — | `complete` \| `failed` |
| method | Var Char | 20 | — | — | e.g. `cc` |
| raw_json | Text | — | — | — | full ITN payload |
| created_at | DateTime | — | — | — | |

---

## 9. `payfast_webhook_events` _(no FKs)_

| Column | Type | Max / options | Notes |
|---|---|---|---|
| m_payment_id | Var Char | 80 · Search Index | |
| pf_payment_id | Var Char | 80 · Search Index | idempotency |
| payment_status | Var Char | 20 | COMPLETE / FAILED / CANCELLED |
| token | Var Char | 80 | subscription token |
| signature_valid | Boolean | — | |
| payload_json | Text | — | full webhook body |
| received_at | DateTime | — | |
| processed | Boolean | Default `false` | |
| process_error | Text | — | |

---

## 10. `activity_log` _(no FKs — soft references)_

| Column | Type | Max / options | Notes |
|---|---|---|---|
| actor_type | Var Char | 20 | admin/staff/client/payfast/system |
| actor_email | Var Char | 120 · Search Index | |
| action | Var Char | 60 · Search Index | e.g. `client.create` |
| entity_type | Var Char | 40 | |
| entity_rowid | Var Char | 50 | soft ref (not FK — keep audit if entity deleted) |
| summary | Var Char | 255 | |
| meta_json | Text | — | |
| created_at | DateTime | — | |

---

## 11. `settings` _(no FKs)_

| Column | Type | Max / options | Notes |
|---|---|---|---|
| key_name | Var Char | 60 · **IsUnique** | `company`, `vat_rate`, `invoice_prefix` |
| value_json | Text | — | JSON string or plain value |

**Suggested seed rows:**

| key_name | value_json |
|---|---|
| vat_rate | `15` |
| invoice_prefix | `"INV-"` |
| company | `{"name":"Manvic Distributors","address":"","vat_number":"","email":"","phone":""}` |

---

## 12. `notification_logs` _(no FKs)_

| Column | Type | Max / options | Notes |
|---|---|---|---|
| template | Var Char | 80 | |
| recipient_email | Var Char | 120 · Search Index | |
| subject | Var Char | 200 | |
| status | Var Char | 20 | SENT / FAILED / SKIPPED |
| provider_message_id | Var Char | 120 | |
| error_message | Text | — | |
| related_type | Var Char | 40 | |
| related_id | Var Char | 50 | soft ref |
| sent_at | DateTime | — | |

---

## 13. `subscriber_links` _(after plans)_

A staff-shared URL that starts a **new subscriber** on one plan. It is not a generic account sign-up. The same link can be used by more than one new subscriber. Each client and subscription stores `subscriber_link_rowid`.

| Column | Type | Max / options | Parent table | On Delete | Notes |
|---|---|---|---|---|---|
| name | Var Char | 120 · Search Index | — | — | label staff see |
| token | Var Char | 64 · **IsUnique** · Search Index | — | — | public URL segment |
| plan_rowid | **Foreign Key** | — | **`plans`** | **Null** | plan the new subscriber joins |
| promotion_rowid | Var Char | 40 | — | — | optional offer stamped onto new subscriptions |
| promotion_name | Var Char | 150 | — | — | name copied when the link is created |
| referred_by | Var Char | 150 | — | — | who referred the client (often installer company) |
| installer_rowid | Var Char | 40 | — | — | installer who created/owns this invite link |
| note | Text | — | — | — | optional note shown on the form |
| active | Boolean | Default `true` | — | — | inactive links return “not available” |
| created_by | Var Char | 120 | — | — | staff or installer email |
| created_at | DateTime | — | — | — | |

Also add on existing `subscriber_links` if the table already exists:

- `promotion_rowid` (Var Char 40)
- `promotion_name` (Var Char 150)
- `referred_by` (Var Char 150)
- `installer_rowid` (Var Char 40)

If `installer_rowid` is missing, the API still scopes installer links by `created_by` (login email). Add `installer_rowid` when you can so staff-assigned ownership works the same way.

Also add on existing tables (Console → edit table → add column):

- `clients.client_type` (Var Char 40)
- `clients.site_name` (Var Char 150)
- `clients.property_address` (Text)
- `clients.unit` (Var Char 40)
- `clients.contact_role` (Var Char 80)
- `clients.subscriber_link_rowid` (Var Char 40)
- `subscriptions.subscriber_link_rowid` (Var Char 40)

---

## 14. `installer_links`

Staff invite URL for a **new installer** (admin creates the link and shares it).

| Column | Type | Max / options | Notes |
|---|---|---|---|
| name | Var Char | 120 · Search Index | label staff see |
| token | Var Char | 64 · **IsUnique** · Search Index | public URL segment |
| referred_by | Var Char | 150 | unused / leave blank (legacy column) |
| note | Text | — | shown on the application form |
| active | Boolean | Default `true` | |
| created_by | Var Char | 120 | staff email |
| created_at | DateTime | — | |

## 15. `installers`

Application created from an installer link. A portal login (`users.role = installer`) is created only when staff approve it.

| Column | Type | Max / options | Notes |
|---|---|---|---|
| installer_link_rowid | Var Char | 40 · Search Index | link they used |
| referred_by | Var Char | 150 | copied from the link |
| company_name | Var Char | 150 | |
| contact_name | Var Char | 120 | |
| email | Var Char | 120 · Search Index | |
| phone | Var Char | 40 | |
| password_hash | Encrypted text | — | used when the application is approved |
| user_rowid | Var Char | 40 | set on approval |
| status | Var Char | 20 · Default `pending` | `pending` \| `approved` \| `rejected` |
| created_at | DateTime | — | |

---

## 16. `consent_records`

Stored when someone accepts the terms and the POPIA notice on a subscriber link. One row per acceptance: version, date, and the account.

| Column | Type | Max / options | Notes |
|---|---|---|---|
| client_rowid | Var Char | 40 | the subscriber account |
| user_rowid | Var Char | 40 | the portal login |
| notice_version | Var Char | 40 | version of the terms and POPIA notice |
| accepted_at | DateTime | — | when they accepted |
| subscriber_link_rowid | Var Char | 40 | the link they used |

## 17. `installer_documents`

Licences and compliance files an **approved installer** uploads (PSIRA, company registration, etc.). Staff set the status. Files live in the Stratus bucket (`STRATUS_BUCKET`). Installers see only their own rows.

| Column | Type | Max / options | Notes |
|---|---|---|---|
| installer_rowid | Var Char | 40 · Search Index | owner; installer portal scopes by this |
| installer_name | Var Char | 150 | company name at upload time |
| document_type | Var Char | 40 | `psira` \| `company_reg` \| `id_responsible` \| `insurance` \| `vat` \| `other` |
| title | Var Char | 150 | label (defaults from document type) |
| expiry_date | Date | — | optional — used to flag expired licences |
| file_name | Var Char | 150 | original file name |
| bucket_name | Var Char | 100 | Stratus bucket the object was stored in |
| object_key | Var Char | 255 | path of the object inside the bucket |
| content_type | Var Char | 80 | |
| status | Var Char | 20 · Default `pending` | `pending` \| `received` \| `approved` \| `resubmit` |
| note | Text | — | staff note, required when status is `resubmit` |
| uploaded_by | Var Char | 120 | login email |
| reviewed_by | Var Char | 120 | staff email |
| created_at | DateTime | — | |
| reviewed_at | DateTime | — | |

## 18. `installer_jobs`

Staff assign a subscription to an approved installer. The installer sees assigned, outstanding, and completed jobs and can add a note.

| Column | Type | Max / options | Notes |
|---|---|---|---|
| subscription_rowid | Var Char | 40 · Search Index | |
| client_rowid | Var Char | 40 | |
| client_name | Var Char | 150 | |
| installer_rowid | Var Char | 40 · Search Index | |
| installer_name | Var Char | 150 | |
| status | Var Char | 20 · Default `unassigned` | `unassigned` \| `assigned` \| `outstanding` \| `completed` |
| allocation_date | Date | — | |
| due_date | Date | — | when the job should be done |
| location | Text | — | site / service address |
| outstanding_action | Text | — | what is still left to do |
| note | Text | — | staff note; also holds the “needs info” message when `needs_info` is true |
| installer_note | Text | — | note from the installer |
| needs_info | Boolean | Default `false` | staff asked for more info / evidence |
| completed_at | DateTime | — | set when status becomes completed |
| created_by | Var Char | 120 | |
| created_at | DateTime | — | |
| updated_at | DateTime | — | |

Also add on an existing `installer_jobs` table if you created it earlier:

- `due_date`, `location`, `outstanding_action`, `needs_info`, `completed_at`

## 19. `promotions`

Commercial offers staff can apply to a subscription: a free period or a temporary price.

| Column | Type | Max / options | Notes |
|---|---|---|---|
| name | Var Char | 150 · Search Index | |
| promo_type | Var Char | 20 | `free_period` \| `temp_price` |
| free_cycles | Int | Default `0` | cycles at no charge |
| temp_amount_cents | BigInt | — | temporary price in cents |
| starts_on | Date | — | |
| ends_on | Date | — | |
| note | Text | — | |
| active | Boolean | Default `true` | |
| created_by | Var Char | 120 | |
| created_at | DateTime | — | |

## 20. `installer_incentives`

Installer payouts stay pending until a second staff action approves or rejects them.

| Column | Type | Max / options | Notes |
|---|---|---|---|
| installer_rowid | Var Char | 40 · Search Index | |
| installer_name | Var Char | 150 | |
| title | Var Char | 150 | |
| amount_cents | BigInt | — | |
| note | Text | — | |
| status | Var Char | 20 · Default `pending` | `pending` \| `approved` \| `rejected` |
| created_by | Var Char | 120 | |
| reviewed_by | Var Char | 120 | |
| created_at | DateTime | — | |
| reviewed_at | DateTime | — | |

Also add on `subscriptions` if missing:

- `referred_by`, `distributor`, `installation_company`, `allocation_date`, `allocation_status`
- `promotion_rowid`, `promotion_name`

## 21. `job_evidence`

Photos or documents an installer uploads as completion evidence for a job. Files live in the Stratus bucket (`STRATUS_BUCKET`).

| Column | Type | Max / options | Notes |
|---|---|---|---|
| job_rowid | Var Char | 40 · Search Index | |
| file_name | Var Char | 150 | |
| bucket_name | Var Char | 100 | |
| object_key | Var Char | 255 | |
| content_type | Var Char | 80 | |
| uploaded_by | Var Char | 120 | |
| created_at | DateTime | — | |

## 22. `subscription_addons` _(after `subscriptions`)_

Extra products, services, plan features, or licences attached to an existing subscription. Soft-remove keeps the row for audit; invoice/payment history is never deleted.

| Column | Type | Max / options | Parent table | On Delete | Notes |
|---|---|---|---|---|---|
| subscription_rowid | **Foreign Key** | Search Index | **`subscriptions`** | **Cascade** | parent subscription; rows die with the sub |
| item_type | Var Char | 20 | — | — | `plan` \| `product` \| `custom` |
| plan_rowid | Var Char | 40 | — | — | when adding a plan feature |
| product_rowid | Var Char | 40 | — | — | when adding a product / licence |
| name | Var Char | 150 · Search Index | — | — | display name |
| note | Text | — | — | — | e.g. licence description (“5-user licence”) |
| quantity | Int | Default `1` | — | — | |
| unit_amount_cents | BigInt | — | — | — | price per unit |
| line_amount_cents | BigInt | — | — | — | quantity × unit |
| billing_type | Var Char | 20 · Default `recurring` | — | — | `recurring` \| `once_off` |
| status | Var Char | 20 · Default `active` | — | — | `active` \| `removed` |
| removed_at | DateTime | — | — | — | set on soft-remove |
| removed_by | Var Char | 120 | — | — | staff email |
| created_by | Var Char | 120 | — | — | |
| created_at | DateTime | — | — | — | |

Recurring active add-ons are included in `subscriptions.amount_cents` (base plan + recurring add-ons). Removing an add-on recalculates that total; past invoices stay unchanged.

---

## Foreign keys summary

| Child table | Column | Parent table | On Delete | Why |
|---|---|---|---|---|
| `users` | `client_rowid` | `clients` | **Null** | Unlink login; don’t delete user |
| `plans` | `product_rowid` | `products` | **Cascade** | Plans belong to product |
| `subscriptions` | `client_rowid` | `clients` | **Cascade** | Subs belong to client |
| `subscriptions` | `plan_rowid` | `plans` | **Null** | Keep billing history |
| `invoices` | `client_rowid` | `clients` | **Null** | Keep tax invoices |
| `invoices` | `subscription_rowid` | `subscriptions` | **Null** | Keep tax invoices |
| `invoice_line_items` | `invoice_rowid` | `invoices` | **Cascade** | Lines belong to invoice |
| `payments` | `invoice_rowid` | `invoices` | **Cascade** | Payments belong to invoice |
| `payments` | `subscription_rowid` | `subscriptions` | **Null** | Keep payment history |
| `payments` | `client_rowid` | `clients` | **Null** | Keep payment history |
| `subscription_addons` | `subscription_rowid` | `subscriptions` | **Cascade** | Add-ons belong to the subscription |

```
products ──Cascade──► plans
clients ──Cascade──► subscriptions ──Null──► plans
clients ──Null──► invoices ──Null──► subscriptions
invoices ──Cascade──► invoice_line_items
invoices ──Cascade──► payments
clients ──Null──► users.client_rowid
clients ──Null──► payments.client_rowid
```

## After creating tables

1. Deploy AppSail (`manvic-api`).
2. Set env vars from `.env.example`.
3. Create admin user (insert into `users` with bcrypt hash).
4. Point Paystack webhook URL to `https://<appsail-host>/api/paystack/webhook`.
