# Isolating untrusted tool execution

Tools that process untrusted content should run in an isolated environment with no access to host files, credentials or networks. Resource limits bound memory and CPU time, and a wall-clock timeout bounds a tool that never finishes. A tool failure must be reported as a failure: treating a crashed or timed-out tool as success silently corrupts downstream results. Capabilities the tool needs should be granted explicitly through narrow, typed interfaces.
