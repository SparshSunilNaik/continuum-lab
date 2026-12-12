# Actor model fundamentals

An actor owns private state and processes one message at a time. Concurrency comes from running many actors, not from sharing memory between them. Because state is never shared, an actor can be moved, restarted or put to sleep as long as its state is persisted somewhere durable. Addressing an actor by a stable key lets callers reach the same logical entity after it restarts.
