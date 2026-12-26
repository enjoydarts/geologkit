# nRF Cloud usage and budget controls

Budget scope is the provider organization and billing period. USD values are represented internally as integer microdollars. A versioned rate card is retained with each reservation and usage attempt so later prices do not alter earlier estimates.

| Meter                          | Free planning cap (month/day) | Pro suggested cap (month/day) |
| ------------------------------ | ----------------------------: | ----------------------------: |
| Combined Wi-Fi/cell ground fix |                    1,000 / 40 |                    1,200 / 40 |
| A-GNSS/P-GNSS                  |                      200 / 10 |                      300 / 10 |
| Reverse geocoding              |                      Disabled |                      100 / 10 |

The table contains configurable planning values, not provider entitlements or guaranteed prices. Verify current plan allowances, fees, other meters and external usage against the provider account before enabling requests. The 15-minute ground-fix cooldown applies to both profiles. Trial traffic, low-battery protection and the underlying cellular quota remain independent constraints.

## Reading the dashboard

The period-end cost forecast scales recorded variable costs by the elapsed share of the billing period after seven days. It adds the current device fees once and applies the monthly minimum. Planning cap dates use average attempts per day after the first 24 hours. A missing date can mean the cap has already been reached, there is too little history, or the projection falls outside the period. Check the attempt count against the cap first.

Request success rates divide recorded successes by all attempts, including pending or uncertain outcomes. Zero attempts yield an unknown rate. A successful assistance download does not establish that GNSS subsequently obtained a fix. Ground Fix requests share one meter. Device records identify the returned Wi-Fi or cellular method when available. Daily buckets use UTC.

## Reservation and outcomes

- Evaluate entitlement, active billing period, current rate card, total cap, meter cap and remaining cost in the same atomic reservation. Concurrent calls must compete against the same balance.
- A device grant reserves its entire allocation on the server. Bind it to the organization, device, meter, period, policy and rate-card versions. Limit its validity to 24 hours or the remaining billing period, whichever is shorter.
- Before an SDK invocation, consume a grant unit durably. Request IDs must remain stable across retries and resets. When the transport outcome is uncertain, retain the reservation until reconciliation. No grant, invalid UTC, clock regression, corrupted storage and expired grants prevent a new request.
- Expiry and revocation do not establish unused balance. Resolve device acknowledgement and in-flight attempts before releasing an allocation. A plan switch retains previous reservations and use within the billing period.
- Reconcile existing server reservations even after the grant expires. If the server confirms `reservation_expired` for the exact locally pending reservation and has no matching server record, the firmware can close that local pending state. A provider request requires the server reservation first. Other conflicts and transport failures retain the pending state for reconciliation. Deploy the receiver before installing firmware that recognizes this response.
- Do not count local GNSS observations as cloud calls. Report actual SDK calls and conservatively reserve additional units where their billing mapping is unverified.

Rates and costs in this project are estimates until matched against provider statements. At 50%, 80%, 95% and 100% of the relevant planning limit, record deduplicated warnings. For a verified Pro plan with explicit warning-only consent, the monetary budget warning uses the greater of the monthly minimum and the sum of recorded request estimates and active-device fees. Failed and uncertain attempts are included because they may have incurred a charge. Remaining budget is the configured budget minus this estimate. Grant reservations are tracked independently to protect hard-stop decisions and account for uncertain or in-flight allocations. Expired grant reservations are retained until reconciliation, but they do not increase the warning-only budget estimate.

The default hard-stop policy refuses discretionary requests at 100% and applies conservative reservation-based balance checks. A verified Pro plan with explicit warning-only consent permits additional reservations above the planning limits, with finite device grants, cooldown, authorization and durable accounting still enforced. Independent provider entitlement limits and contract validity continue to apply.

## Provider billing verification

The legacy nRF Cloud `GET /v1/account/usage` endpoint is deprecated and has no replacement in the current REST API. Use the nRF Cloud portal's **Admin → Billing** usage summary and invoices as provider-side verification. Imported invoice totals can be reconciled against GeoLogKit estimates. Location history covers successful location requests. See the [nRF Cloud transition guide](https://docs.nrfcloud.com/docs/nrfcloud/transition-guide), [REST API transition guide](https://docs.nrfcloud.com/docs/nrfcloud/rest-api-transition), and [Location Services documentation](https://docs.nrfcloud.com/docs/platform/location-services).

## Email alerts

Configure email alerts at the thresholds appropriate for your deployment. Deduplicate notification delivery by organization, billing period, meter and threshold. Usage-based monetary warnings have a distinct notification key so that a previous reservation-based warning cannot suppress a later usage-based warning. Keep sender credentials and recipient configuration outside source control. A provider timeout is an uncertain delivery and must not trigger uncontrolled duplicate notifications. No coordinates or credentials should appear in alert emails.


An hourly spike requires at least five attempts for one meter and at least three times its mean hourly count over the preceding seven days. The comparison excludes the latest hour and includes hours with no requests. The dashboard shows active spikes. Verified plans with email configured and the 100% threshold enabled also send one spike notification per meter per UTC day at most. This warning does not change device permissions.
