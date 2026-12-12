# Idempotency keys for external side effects

An idempotency key names one logical operation. A service that stores the key together with the operation result can answer a repeated request with the original result instead of performing the effect twice. The key must be derived from stable identifiers, never from attempt numbers or timestamps. Reusing a key with a different payload is a conflict and must be rejected. Deduplication is only as durable as the store that holds the keys.
