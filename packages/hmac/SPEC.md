# HMAC Push Wire Contract

Task 4 freezes the ingestion push contract for clients and verifiers.

## Required headers

- `X-Ingest-Device-Id: <deviceId>` selects the stable per-device secret. The server resolves this selector through `devices.device_id` to the owning tenant and encrypted HMAC secret reference.
- `X-Ingest-Signature: t=<unix>,v1=<hex>` carries the Unix timestamp and v1 HMAC digest.
- `X-Ingest-Delivery-Id: <uuid>` is the replay-protection nonce persisted by ingestion.

## Canonical signing string

The signed payload is exactly:

```text
t + "." + rawBody
```

`rawBody` means the exact request bytes as received. Verifiers must not parse JSON and re-serialize it before verification because key order, whitespace, and trailing newlines are part of the signed bytes.

## Freshness and rotation

Verifiers must reject signatures outside the 300-second freshness window. During dual-secret rotation, verifiers may check the current encrypted device-HMAC-secret reference and the immediately previous encrypted reference for the same `deviceId`; raw HMAC secrets must never be sent to clients or stored in plaintext columns.
