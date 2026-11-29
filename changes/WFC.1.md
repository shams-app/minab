---
type: added
scope: runtime
breaking: false
---
Stored functions: a host gives `storedFunctions` (name, typed parameters, return type, the body as source, version) to `createMinab` or `createWorkerMinab`, and any program calls one by name, like its own `fn` (`.total == .net + vatOf(.net, 9)`). A stored function must be pure and never call itself in a cycle (`function.notPure`, `function.recursive`, `function.nameTaken`); `libraryDiagnostics()` lists the problems, `analysis.storedFunctions` names the functions a program calls, and `prepared.compileRowSql({ table, alias })` turns a condition on one row into one SQL boolean for the host's own `WHERE`.
