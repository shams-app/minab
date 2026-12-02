---
type: added
scope: runtime
breaking: false
---
A host input may follow the schema: a record of a table (`'#Order'`), a list of records (`'#Order[]'`), or an object with objects, records and `USER` fields inside, up to 4 levels, so `request.customer.name` and `steps.managerApproval.comment` are checked like `.` in a rule. `prepared.analysis.inputReads` lists the dotted paths a program reads from host inputs (`request.amount`, `steps.*`).
