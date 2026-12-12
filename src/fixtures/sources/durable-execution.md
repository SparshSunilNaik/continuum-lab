# Durable execution and replay

Durable execution records the result of each completed step so that a restarted workflow can replay recorded results instead of repeating work. A step whose effect completed but whose result was not recorded will run again after a restart. Durable execution therefore guarantees at-least-once step execution, and exactly-once effects require the step itself to be idempotent. Recovery depends on the recorded history surviving the failure.
