-- Pincode delivery checks logged by the storefront "check delivery time" widget.
--
-- One row per pincode, re-stamped on every fresh (non-cached) check. The table is
-- the source for the GoKwik hide-COD export:
--   GET /api/admin/delivery/cod-restricted?format=text
-- returns every pincode that is deliverable but NOT on Cash on Delivery, i.e. the
-- pincodes only our direct Ekart account covers.
--
-- Run in the Supabase SQL editor (project used by exchange-return-tracking).
-- The API works without this table; writes are skipped and retried hourly.

create table if not exists public.pincode_delivery_checks (
    pincode         text        primary key,
    serviceable     boolean     not null default false,
    -- false means: deliverable, but COD must be hidden at checkout
    cod_available   boolean     not null default false,
    -- which probe produced the verdict: shiprocket | delhivery | ekart | none
    source          text,
    city            text,
    state           text,
    eta_date        date,
    eta_days        integer,
    -- courier names the aggregators offered, for ops review
    carriers        jsonb       not null default '[]'::jsonb,
    -- why COD is off, e.g. 'ekart_only'
    reason          text,
    last_checked_at timestamptz not null default now(),
    created_at      timestamptz not null default now()
);

-- The export sorts newest-first, and the COD-restricted filter is the hot path.
create index if not exists pincode_delivery_checks_cod_idx
    on public.pincode_delivery_checks (serviceable, cod_available, last_checked_at desc);

comment on table public.pincode_delivery_checks is
    'Storefront pincode serviceability verdicts; cod_available=false rows feed the GoKwik hide-COD payment rules.';
