# Minab Language Specification

**Status:** Stable
**Scope:** Language reference for the pipeline query layer and the standalone expression/validation layer.

---

## 1. Overview

Minab is a small language with two layers that share a single expression sub-language:

1. **Pipeline layer** — `FROM / JOIN / WHERE / GROUPBY / HAVING / SELECT / ORDERBY / LIMIT`, for querying tabular data. Produces a table (a stream of records) or, when reduced (e.g. by an aggregate `SELECT` with no `GROUPBY`), a single record.
2. **Expression layer** — a standalone sub-language usable without any `FROM`, for validation rules. Produces a scalar (typically boolean).

Because both layers share the same expression grammar, anything you can write in a `WHERE` clause you can also write as a standalone validation rule, and vice versa.

Design principle: **ad-hoc convenience over upfront declaration.** Any table can be referenced inline via `#TableName` anywhere an expression is expected — no prior `JOIN` or `USING` clause is required. This keeps validation rules and one-off cross-table checks short, at the cost of static analyzability (you cannot tell which tables a rule touches just by reading its header — you have to scan the body).

---

## 2. Context Sigils

Single-character (or single-keyword) tokens that resolve to a position in the current scope stack. These are the core of what makes the expression language usable both inside a pipeline and standalone.

| Symbol | Name | Meaning |
|---|---|---|
| `.` | `CurrentRecord` | The current record in the innermost active scope. `.field` accesses a field on it. |
| `$` | `FieldValue` | The value of the field currently being validated. Only meaningful inside a `field` rule. |
| `^` | `ParentRecord` | The enclosing scope's `.` — one level up. Used to "escape" a nested filter or subquery back to the row that opened it. |
| `#alias` | `NamedScope` | A named scope referencing any table, view, subquery, or join alias — e.g. `#Customer`, `#o`. Can be opened inline without a prior declaration. |
| `@name` | `SpecialUserRef` | A special user that the host declares for this place, such as `@currentUser`. It is a `USER` (§7.8). `name` is a name (§2.3), never a text or an expression. |
| `@@name` | `GroupRef` | A group of the workspace, such as `@@Sales`. It is a `USERGROUP` (§7.8). `@@` is one token, so `@@Sales` never reads as `@` and `@Sales`. |
| `!` | `UnaryExpression` | Not a scope sigil. As a prefix in front of a user or a group, it means everyone except it: `!@@Interns` (§7.8). A `BOOLEAN` keeps `NOT`. |
| `KEY` | `GroupKeyRef` | The group key, bound after a `GROUPBY` clause. |
| `.$index` | `IndexRef` | The zero-based position of the current element within the nearest enclosing array-typed `[...]` filter or `WHERE` clause (§3.5). Only meaningful when that source is array-like — a `JSON` array or an in-memory `T[]` — not a relational `collection(Table)`, which has no inherent position. |

### 2.1 Design rationale

- `.` and `$` are split rather than overloaded because they answer different questions: *"what record am I on"* vs. *"what value am I checking."* A field-level rule needs both simultaneously (e.g. compare the field's own value against something else on the same record).
- `^` is the cheap, positional escape hatch — "one level up, whatever that is." It requires no name and reads naturally in nested filters.
- `#alias` is the named, arbitrary-depth escape hatch — "this specific thing, however deep I am." It's what lets you jump into an entirely unrelated table. It also doubles as a disambiguation prefix for joined scopes: bare `alias.field` is the default (§4.2), and `#alias` is reserved for the rare case where an alias's name would otherwise be confusable with a real field name in the same expression.
- `KEY` is spelled out (not a symbol) because group keys are a comparatively rare, structurally distinct concept — it doesn't need to compete for a single character, and spelling it out avoids confusion with `.` inside a grouped pipeline (where `.` still refers to the current *row within the group*, not the key).
- `.$index` is spelled out for the same reason as `KEY`: a rare, structurally distinct concept (an ordinal position, not a value) that doesn't need its own single character. It's written as one atomic token (the `.` is part of the keyword itself, not a separate `CurrentRecord` sigil followed by a member) — kept distinct from bare `$` (`FieldValue`, only meaningful in a field-level validation rule) purely by not overlapping at all, rather than by relying on lookahead to tell them apart.

### 2.2 Scoping rule

Sigils resolve against a **scope stack**, pushed by:

- Entering a `FROM`/`JOIN` source (pushes the primary/aliased scope)
- Entering a `[...]` filter or index on a collection (pushes the collection's element as the new `.`)
- Entering a `for-in` loop body (§9.4) over a collection (pushes the collection's element as the new `.`, exactly like `[...]` — the loop's named variable is simply an alias for that same element, the same relationship a `FROM`/`JOIN` alias has to bare `.field`, §4.2)
- Entering a subquery `(...)` used as an expression
- Opening `#Table` inline (pushes that table's row scope, without affecting `.`)

`^` always refers to the scope immediately below the current one on the stack. `#alias` refers to a named scope regardless of stack depth.

`KEY` is the group key of the nearest `GROUPBY` (§4.1). With several keys it is a record, and `KEY.<name>` reads one key.

---

### 2.3 Names

A name is the name of a table, a field, an alias, a variable, a function, a parameter, a loop variable, a label or a JSON key. Names are case-sensitive and are compared exactly (no case folding, no locale rules). Two ways to write a name:

- **Plain name.** A Unicode letter or `_` first. Then letters, digits (`\p{N}`), `_`, and (not first) the zero-width non-joiner U+200C and the zero-width joiner U+200D, which Persian words use inside a word. So Persian, Arabic, Turkish, Cyrillic, Greek, Hebrew, Devanagari, CJK and Hangul names all work.
- **Backtick name.** Any text between backticks: `` `Order date` ``. Inside, `` \` `` is a backtick and `\\` is a backslash. A backtick name may hold spaces, symbols, digits first, and a keyword (`` .`FROM` `` is a field named `FROM`).

Keywords are ASCII only and case-sensitive. A name that only starts like a keyword is a name: `FROMا` is one name, because the longer match wins.

The name is the text without backticks and escapes. `` `a b` `` and a field `a b` in the schema are the same name. In diagnostics the name is shown without backticks.

```
// schema: table سفارش with columns مبلغ (DECIMAL) and وضعیت (TEXT)
FROM سفارش
WHERE .وضعیت == "ارسال‌شده" AND .مبلغ > 100
SELECT .مبلغ AS مبلغ_کل
```

Names with spaces or symbols use backticks:

```
.`Order date` <= .`Ship date`
```

Turkish letters work too:

```
.İl == "İzmir"
```

**Physical names.** The host schema may give a table or a column a `sqlName`: its name in the database, when it differs from the Minab name. The compiled SQL uses `sqlName ?? name`. Result rows and `SELECT` aliases always use Minab names. `primaryKey` names a schema column (and is mapped through its `sqlName`); `foreignKey` is already a physical column name.

## 3. Relational Fields & Traversal

Fields in the schema can be:

- **scalar** — an ordinary value
- **ref(Table)** — a many-to-one pointer to a single row in another table
- **collection(Table)** — a one-to-many pointer to a set of rows in another table

### 3.1 Traversal rule

- `.field` on a **record** follows the relation: for `scalar` it returns the value, for `ref` it returns the related record, for `collection` it returns the related collection.
- `.field` on a **collection** **broadcasts**: it returns a collection of that field's value across every element (comparable to XPath node-set access or `jq`'s `.[].field`).
- If a `ref` is itself `null`, `.field` on it (and any further chained `.field` after that) evaluates to `null` rather than erroring — see §7.7 for the full rule and what it doesn't yet cover.

This means aggregation needs no special mapping syntax — aggregate functions are just functions over collections:

```
SUM(.orders.total)
```

`.orders` → collection of `Order`. `.total` broadcasts over it → collection of numbers. `SUM` reduces it → scalar.

A `ref` is **not compared with a key value directly**. A relation is compared through its key field, so `.customer.id == x` is valid and `.customer == x` is a type error (`type.relationComparedToKey`; its message names the long form, for example "compare `.customer.id`, not `.customer`"). This holds for `==`, `!=` and `IN`.

### 3.2 Inline filtering

Collections can be filtered inline with postfix `[...]`, without a subquery:

```
.orders[.status == "cancelled"]
```

Inside `[...]`, `.` rebinds to each element of the collection; the enclosing record becomes reachable via `^`:

```
.orders[.total > ^.credit_limit]
```

### 3.3 Unrelated tables

For tables with **no declared relation**, open them inline with `#Table`:

```
EXISTS(#Customer[.id == $])
```

`#Customer` opens the whole `Customer` table as a scope. `.` inside `[...]` is each `Customer` row. `$` is the field value being validated (see §6). No `JOIN` or prior declaration is required.

### 3.4 The collection boundary (resolved — §12 item 7)

`ref` chains stay fully implicit no matter how deep — `.customer.billing_address.country` is always just a sequence of single-row lookups, so there's no cost boundary to cross and nothing needs to change about how you write it.

**Crossing a `collection` field is different.** The moment a traversal chain touches a `collection` field — directly, or by broadcasting a further `.field` through one (§3.1) — the result is a *collection*, not a scalar. A collection-valued expression **cannot be used directly** anywhere a scalar or boolean is truly required: not in a comparison, not in arithmetic, not as a bare `WHERE`/`HAVING` condition or validation rule (§6). It must first be reduced by one of:

- an **aggregate function** over the (optionally broadcast) collection — `SUM(.orders.total)`, `COUNT(.orders)`, `AVG(.orders.total)`
- a **predicate function** over an inline-filtered collection — `EXISTS(.orders[.total > 100])`, or `ALL`/`ANY` following the same shape

So this is **invalid** — `.orders.total` is a collection, and `>` expects a scalar on both sides:

```
WHERE .orders.total > 100     ✗ invalid — .orders.total is a collection
```

This is what you'd write instead, depending on which question you actually mean:

```
WHERE EXISTS(.orders[.total > 100])     // "at least one order over 100"
WHERE SUM(.orders.total) > 100          // "orders' combined total is over 100"
WHERE COUNT(.orders[.total > 100]) >= 3 // "at least 3 orders over 100"
```

**`SELECT` is not one of these positions.** Unlike `WHERE`/`HAVING`/comparison/arithmetic — which need a definite scalar or boolean to evaluate — a `SELECT` item is a projection: it just says what shape this row's output has. A raw `collection` there is a legitimate nested result, not a type error:

```
FROM Customer SELECT .id, .orders AS orders   // fine — each row's "orders" is that customer's whole order collection, nested
```

Note the WHERE/comparison/arithmetic restriction is a **semantic rule, not a syntactic one** — the grammar's `Expression` production (§11) doesn't track whether a chain resolves to a scalar or a collection, so `.orders.total > 100` still parses without error. Catching the violation requires a type-checking pass that follows each `.field` step against the schema's `scalar` / `ref` / `collection` declarations (§3) and flags any collection-valued expression used in a scalar-expecting position — the same kind of post-linking Langium **validation-phase** check used for variable type-checking (§12 item 8).

### 3.5 Positional access

The postfix `[...]` from §3.2 has **two readings**, disambiguated by the type of the expression inside the brackets, not by any new grammar — `FilterAccess` (§11) is the one production behind both:

- a **boolean** expression inside `[...]` is a **filter** — the existing §3.2 behavior, valid on a relational `collection(Table)`, a `JSON` array, or an in-memory `T[]`.
- an **integer** expression inside `[...]` is a **positional index** — valid only on a `JSON` array or an in-memory `T[]`, since both have a defined element order. On a relational `collection(Table)`, an integer index is a **semantic error, not a parse error**: a query's row order isn't guaranteed without an explicit `ORDERBY`, so "the 3rd row" isn't a well-defined thing to ask for — the grammar accepts `.orders[2]` exactly as readily as `.orders[.total > 100]`, and the validation pass is what rejects the former when `.orders` is a relational collection.

```
.tags[2]                          // valid: .tags is a JSON array, positional
.customers[.city == "Istanbul"]   // valid: boolean filter, works on any of the three kinds
.orders[2]                        ✗ invalid — .orders is a relational collection(Order); no stable position
```

A **text** expression inside `[...]` on a `JSON` value is a third reading: a key (§7.3.1).

The index expression doesn't have to be a literal — `.tags[i]` is fine for a variable `i: INTEGER` — because every element of an array shares one element type, so there's nothing type-inference needs the literal value *for* (contrast this with `TupleAccess`, §7.6, where the index must be a literal precisely because a tuple's positions each have their own, possibly different, type — a variable index into a tuple couldn't be resolved to a single type at all).

`.$index` (§2) is the companion to this: inside a `[...]` filter, or a `WHERE` clause, over an array-like source, `.$index` gives the current element's position — so `.customers[2]` and `FROM .customers WHERE .$index == 2 SELECT .` describe the same thing two ways. Same legality rule as the integer-index form above: meaningful only against `JSON`/`T[]` sources, a semantic error against a relational collection.

---

## 4. Pipeline Layer

### 4.1 Clause order

```
FROM <source> [AS alias]
  [JOIN|LEFTJOIN|CROSSJOIN <source> AS alias [ON <expr>]]*
  [WHERE <expr>]
  [GROUPBY <expr> [AS name] [, <expr> [AS name]]*]
  [HAVING <expr>]
  [SELECT [DISTINCT] <expr> [AS alias] [, ...]]
  [ORDERBY <expr> [ASC|DESC] [, ...]]
  [LIMIT <n> [OFFSET <n>]]
```

Semantics per clause, in evaluation order:

1. **FROM** — establishes the primary scope. Its source can be a bare schema table name (`FROM Order`), an ad-hoc `#Table` reference (`FROM #Customers`, same sigil as everywhere else — no prior declaration needed), or a `.field` off an enclosing record (`FROM .orders`), optionally narrowed by an inline filter (`FROM .orders[.status == "paid"]`, same meaning as §3.2) — meaningful when that field is a relational `collection(Table)` or a `JSON`-array value (§7.3), and only valid when a `.`-scope is actually active (inside a function/loop/DML statement operating on a record, not at bare top level with no enclosing record). Its alias is implicit either way: fields on it are reachable as bare `.field` (or `alias.field`) without needing `#`.
2. **JOIN** — adds another scope. `ON` is an ordinary boolean expression comparing fields from any active scope. `LEFTJOIN` preserves unmatched left-side rows with nulls on the right; `CROSSJOIN` takes no `ON` and produces the full cross-product.
3. **WHERE** — filters the joined row stream.
4. **GROUPBY** — partitions the stream by one or more key expressions. Inside and after this clause, `.` refers to *a row within the current group* (so aggregate functions like `SUM(.total)` still work), and `KEY` refers to the group key. A key may be given a name with `AS` (`GROUPBY .status AS s`). With a single key, the name changes nothing: `KEY` is the key itself, with or without a name. Names must be unique (`query.duplicateGroupKeyName`). With **several keys**, `KEY` is a record of the keys, and `KEY.<name>` reads one of them (in `HAVING`, `SELECT` and `ORDERBY`). A key is named by its `AS` name; a key that is a plain field path is also named by its last field (`.customer.country` is `country`). A computed key with no name is the error `query.unnamedGroupKey` ("give this group key a name with `AS`"). A bare `KEY`, or a `KEY.<name>` that no key has, is the error `query.keyNeedsName`. Names, including those taken from a field path, must be unique.
5. **HAVING** — filters the *grouped* stream, evaluated after aggregation, so aggregate calls are valid here.
6. **SELECT** — projects final columns. Each item may be aliased with `AS`. `SELECT *` selects every column of the row instead of listing them; omitting `SELECT` entirely is also still valid (§4.1 shows it as optional) — the two are different things, not the same "no explicit projection" case. An optional `DISTINCT` immediately after `SELECT` deduplicates the projected rows — deduplication is by the full projected tuple (every selected column together), not any single column, matching standard SQL `SELECT DISTINCT` semantics.
7. **ORDERBY** — sorts the result. `ASC` is the default. Each sort key is either a `SELECT` alias (`ORDERBY total DESC`) or any expression over the source row (`ORDERBY .created_at DESC`), even a column that `SELECT` does not list. An alias name wins over a source column with the same name.
8. **LIMIT / OFFSET** — truncates and pages the result.

### 4.2 Scope aliasing convention

- The **primary `FROM` scope** is implicit: use bare `.` or bare `alias.field`.
- **Bare `alias.field` is always allowed** for every joined scope too, regardless of how many scopes are active — there's no rule that kicks in "once you have more than one joined scope."
- **`#alias` is reserved for disambiguation**: use it only when a join alias's name would otherwise be confusable with a real field name reachable in the same expression — most commonly when a joined alias shares its name with a relation field also reachable by traversal (e.g. joining `Customer AS customer` alongside an `Order`-side `.customer` ref field). Prefixing with `#customer` makes it unambiguous that you mean the named scope, not the field.

```
FROM Order
JOIN Customer AS customer ON .customer.id == customer.id
SELECT .id, #customer.name AS customer_name   // '#' disambiguates the alias from Order's own `.customer` field
```

Outside a collision like that, `#alias` and bare `alias.field` are equivalent — bare is the default/recommended form.

### 4.2.1 Group expressions

A **group expression** is one expression that is evaluated for a group of rows of one table. It is the `SELECT` part of a `GROUPBY` query without the query around it. A host asks for it by naming the group table (`ruleContext.groupTable`). The program text is only the expression.

```
SUM(.Revenue) - SUM(.Cost)           // the profit of the group
SUM(.Price * .Units)                 // multiplies per row, then adds
SUM(.Profit) / SUM(.Revenue)         // a ratio of two sums
```

1. **Rows.** `.` is a row **in the group**, as inside `GROUPBY` (§4.1 item 4). A column is written `.Revenue`; a name with spaces or non-Latin letters is quoted (§2.3), for example ``.`Total cost` ``.
2. **Aggregates.** `SUM`, `AVG`, `MIN`, `MAX` and `COUNT` read their argument once for each row. The argument is an expression over `.` columns: `SUM(.Price * .Units)` is the sum of the products. A `null` value is left out, as in SQL. A `.Column` outside an aggregate is the error `aggregate.fieldOutsideAggregate`. An aggregate inside an aggregate is `aggregate.nested`.
3. **Empty group.** `SUM`, `AVG`, `MIN` and `MAX` give `null`. `COUNT` gives `0`. So the type of `SUM`, `AVG`, `MIN` and `MAX` is nullable here.
4. **Division by zero.** In a group expression `/`, `%` and `\` by zero give `null`, not the error `eval.divisionByZero`. The type of these operators is nullable. Every other program, and every `GROUPBY` query, keeps the error (§7.3).
5. **What it may contain.** Literals, arithmetic, comparison, `and`/`or`, `if` and `switch` (with values only), the number, text and null built-ins, and `currentUser` and `NOW()` when the host declared them. Anything else is the error `groupExpression.unsupported`, with the construct in `params`: statements and `fn`, `FROM` queries, user and host functions, `$`, `^`, `#Table`, relations (`.customer.name`, `.orders`), filters, and host inputs other than `currentUser`.
6. **Running.** The host gives the rows of one group (`RunInputs.groupRows`, plain values by column name). The data port is never used, so the analysis tier is `local`. `DECIMAL` sums are exact.

### 4.3 Examples

**Filter, project, sort:**
```
FROM Order
WHERE .status == "shipped" AND .customer.country == "US"
SELECT .id, .total, .customer.name AS customer_name
ORDERBY .total DESC
LIMIT 20
```

**Select every column:**
```
FROM Customers
SELECT *
```

**Deduplicate projected rows:**
```
FROM Order
SELECT DISTINCT .customer.country
```

**Join on declared relation:**
```
FROM Order AS o
JOIN Shipment AS s ON o.tracking_code == s.tracking_code
WHERE s.status == "delivered"
SELECT o.id, o.total, s.delivered_at AS shipped_at
ORDERBY o.total DESC
LIMIT 20
```

**Group, aggregate, filter grouped data:**
```
FROM Order
GROUPBY .customer
HAVING SUM(.total) > 1000
SELECT KEY.name AS customer_name, SUM(.total) AS total_spent, COUNT(.) AS order_count
ORDERBY total_spent DESC
```

**Cross join:**
```
FROM Product AS p
CROSSJOIN Warehouse AS w
SELECT p.name, w.name, p.id == w.default_product_id AS is_default
```

---

## 5. Expression Language

### 5.1 Operator precedence (low → high)

```
OR
AND
NOT
comparison   (== != < <= > >= IN LIKE is isnot)
additive     (+ - |)
multiplicative (* / % \ &)
unary        (- + !)
postfix      (.member  [filter]  (call))
primary      (literals, sigils, ( ), [ ])
```

Notes:

- **What `+`, `/` and `%` do** (the interpreter and the compiled SQL give the same answer):

  | Operator | Operands | Result |
  |---|---|---|
  | `+` | two numbers | a number (`DECIMAL` if one side is) |
  | `+` | two texts (`TEXT` or `CITEXT`) | `TEXT`: the texts joined, `"a" + "b"` is `"ab"` (SQL `\|\|`). A `null` side gives `null` |
  | `+` | a text and a number | a type error. Use `CAST`, for example `"Order " + CAST(.number AS TEXT)` |
  | `/` | two numbers | always a `DECIMAL`, with 16 digits after the point, rounded half away from zero. `7 / 2` is `3.5`, `1 / 3` is `0.3333333333333333`, `2 / 3` is `0.6666666666666667` |
  | `%` | two numbers | the remainder, with the sign of the left side: `-7 % 3` is `-1`, `7.5 % 2` is `1.5` |
  | `\` | two numbers | integer division: always an `INTEGER`, even for `DECIMAL` operands, cut toward zero (not rounded): `7 \ 2` is `3`, `-7 \ 2` is `-3`, `7.9 \ 2` is `3`. `a == (a \ b) * b + a % b` for every sign. A result outside the safe integer range is `eval.integerOutOfRange` in the interpreter |

  | `+ - * / % \`, unary `-` | a side that is `null` at run time | `null`. This comes before any other check, so `null / 0` is `null`, not an error. The result type is nullable when an operand is nullable (§7.7, D46) |
  | `< <= > >=`, `LIKE` | a side that is `null` at run time | `false`, never `null`: `NOT (.n < 5)` is `true` when `.n` is `null`. The literal `null` next to them is still a check error (§7.7, D46) |

  **Users and groups.** `+`, `-`, `&` and `|` are also the set operators of `USERGROUP` (§7.8): union, difference, intersection and "in exactly one of the two". The checker takes the meaning from the operand types, as it does for a text `+`. `&` has the precedence of `*`, so `A + B & C` is `A + (B & C)`. `|` has the precedence of `+`, and the prefix `!` is a unary operator like `-`, so `!A & B` is `(!A) & B`. `|` is also part of the longer tokens `|=` (§9.3) and `:|` (§10.3), which keep their meaning. `&` and `|` work only on users and groups: on other types they are the error `type.setOperandType`.

  `/`, `%` and `\` by zero are the evaluation error `eval.divisionByZero` (Postgres `22012`). `\` has the same precedence as `*`, `/` and `%`; it is only an operator outside a string and outside a backtick name, where `\` is still an escape (§2.3).
- `NOT` binds tighter than `AND`/`OR` but looser than comparison, and is right-recursive into itself: `NOT NOT x` is valid; `NOT x == y` parses as `NOT (x == y)`.
- `IN` and `LIKE` are **non-chaining** comparison operators — `a < b < c` is not valid, matching standard convention. `IN` expects a `ListLiteral` or collection expression on the right, and is defined as repeated `==` under the hood — which is why `null` is a fine element to include in that list (§7.7), even though `null` isn't a valid operand for `LIKE` itself.
- `is`/`isnot` are also non-chaining, same tier — see §5.6.
- List literals use `[...]` — e.g. `.status IN ["pending", "shipped"]`. This is grammatically distinct from the postfix filter `[...]` (one is a primary expression, the other suffixes a collection expression), but the two can look visually similar; §12 item 4 says how to read them.

### 5.2 Literals

| Kind | Syntax |
|---|---|
| String | `"..."` or `'...'` |
| Number | `123`, `12.5` |
| Boolean | `true`, `false` |
| Null | `null` or `NULL` |
| List | `[expr, expr, ...]` |
| Object | `{ key: value, ... }` — see §7.3 for shorthand properties and JSON-specific behavior |

`null` and `NULL` are the exact same literal — same AST node, same value, no semantic difference. The casing is purely a readability convention, not enforced by the grammar: lowercase `null` reads naturally next to JSON-value contexts (§7.3, §5.6), uppercase `NULL` reads naturally next to relational/DML contexts (§10). Use whichever fits the surrounding code; nothing checks which one you picked.

### 5.3 Functions

Functions are ordinary postfix calls: `name(arg, arg, ...)`. Aggregate functions (`SUM`, `COUNT`, `AVG`, `MIN`, `MAX`) and predicate functions (`EXISTS`, `ALL`, `ANY`) operate over collections, which are produced naturally by relational traversal (§3) or by inline filters.

```
EXISTS(.orders[.status == "cancelled"])
COUNT(.orders) > 0
AVG(.orders.total)
```

**Built-in vs. user-defined (§12 item 10, revised 2026-09-24):** a user function is called by its name, exactly like a built-in: `discounted(.total, 15)`. The grammar does not tell the two apart — `CallExpression` (`Name(...)`) parses for any identifier. The type checker resolves the name: a built-in first, otherwise a `fn` declared in the program; a name that is neither is the error `unknown function "foo"`. Two rules keep the two apart, so a built-in added later can never change the meaning of an existing program:

- **Built-in names are ALL UPPERCASE** (`COUNT`, `SUM`, `EXISTS`, ...). A user `fn` name **must contain at least one lowercase letter**. Declaring `fn SUM(...)` or `fn TAX(...)` is an error (`call.functionNameCase`); `fn tax(...)` is fine.
- **A function name is not reused.** A `let` or a parameter may not have the name of a declared `fn` (`scope.nameIsFunction`), and a `fn` may not have the name of a table in the schema (`scope.functionNameIsTable`). Functions are not values in Minab (§8), so a name before `(` can only be a function; this rule keeps `total` and `total(...)` from looking related.

#### 5.3.1 Built-in function signatures

Built-ins are table-driven (`src/language/minab-builtins.ts`): each has a name, a kind, parameters (a type rule, optional, or rest) and a return-type rule. The checker, the interpreter and the SQL compiler all read that one table. A wrong number of arguments is `call.wrongArgumentCount` (the aggregates and predicates keep `call.builtinArity`); a wrong argument type is `call.argumentType`.

**Aggregates and predicates.** Each takes one collection and is polymorphic over its element type `T`, not a single fixed signature:

| Function | Signature | Notes |
|---|---|---|
| `COUNT` | `(collection<T>) -> INTEGER` | Any `T`. Counts elements. `COUNT` also takes a `JSON` value, `(JSON) -> INTEGER`: the number of elements of a `JSON` array, and `0` for any other value, a missing key and `null` (§7.3.1). In a grouped query, `COUNT(.column)` of a `JSON` column stays the count of the group. |
| `SUM` | `(collection<N>) -> N` | `N` is `INTEGER` or `DECIMAL` — preserves the numeric type, no auto-widening. |
| `AVG` | `(collection<N>) -> DECIMAL` | `N` is `INTEGER` or `DECIMAL`; the average is always fractional regardless of the input type. |
| `MIN` | `(collection<T>) -> T` | `T` must be orderable: `INTEGER`, `DECIMAL`, `TEXT`, `CITEXT`, `DATE`, `TIME`, or `DATETIME` — not `UUID`, `BOOLEAN`, or `JSON` (§7.2). |
| `MAX` | `(collection<T>) -> T` | Same orderability constraint as `MIN`. |
| `EXISTS` | `(collection<T>) -> BOOLEAN` | Any `T`; `true` iff the collection is non-empty. |
| `ALL` | `(collection<BOOLEAN>) -> BOOLEAN` | Typically a broadcast boolean column, e.g. `ALL(.orders.paid)`. |
| `ANY` | `(collection<BOOLEAN>) -> BOOLEAN` | Same shape as `ALL`. |

**Scalar functions (decision D20).** Each reads values and gives a value. Both runtimes give the same answer (a differential test proves it).

**Null rule.** A `null` argument gives `null` (§7.7), except for `COALESCE`, `GREATEST` and `LEAST`, which handle `null` themselves. The result type is nullable when any argument is nullable (for `COALESCE`, `GREATEST` and `LEAST`: when all are).

| Function | Signature | Notes |
|---|---|---|
| `LOWER(s)`, `UPPER(s)` | `(TEXT) -> TEXT` | `CITEXT` stays `CITEXT`. Unicode case mapping, not locale-specific. |
| `LOWER(s, language)`, `UPPER(s, language)` | `(TEXT, TEXT) -> TEXT` | The case of one language. The only language is `"tr"` (Turkish): `i` ↔ `İ` and `ı` ↔ `I`, so `UPPER("istanbul", "tr")` is `İSTANBUL` and `LOWER("ISPARTA", "tr")` is `ısparta`. Another language is a run error. In SQL the language must be the text literal `"tr"`: the four Turkish letters are mapped first (`translate`), so the database needs no Turkish collation. A language that is not a literal has no SQL form, so inside a query it is `compile.notSql`; elsewhere the interpreter runs it. |
| `TRIM(s)` | `(TEXT) -> TEXT` | Removes spaces, tabs and line breaks at both ends. |
| `LENGTH(s)` | `(TEXT) -> INTEGER` | Counts Unicode code points, like Postgres `char_length`: `LENGTH("😀")` is `1`, `LENGTH("سلام")` is `4`. |
| `SUBSTRING(s, start, length?)` | `(TEXT, INTEGER, INTEGER?) -> TEXT` | 1-based, counted in code points, like SQL. Without `length`, it reads to the end. A negative `length` is an error. |
| `REPLACE(s, from, to)` | `(TEXT, TEXT, TEXT) -> TEXT` | Replaces every match. An empty `from` changes nothing. |
| `STARTS_WITH(s, part)`, `ENDS_WITH(s, part)`, `CONTAINS(s, part)` | `(TEXT, TEXT) -> BOOLEAN` | Ignore case when either side is `CITEXT`. `%` and `_` in `part` are plain characters, not wildcards. |
| `COALESCE(a, b, …)` | `(T, T, …) -> T` | At least two arguments. First value that is not `null`. `INTEGER` and `DECIMAL` may mix (the result is `DECIMAL`). Not nullable when any argument is not nullable. |
| `ROUND(n, digits?)` | `(N, INTEGER?) -> N` | Half away from zero (`ROUND(2.5)` is `3`, `ROUND(-2.5)` is `-3`); exact for `DECIMAL` (`ROUND(1.005, 2)` is `1.01`). `digits` defaults to `0` and may be negative. |
| `ABS(n)` | `(N) -> N` | |
| `FLOOR(n)`, `CEIL(n)` | `(N) -> INTEGER` | Round down, round up. |
| `GREATEST(a, b, …)`, `LEAST(a, b, …)` | `(T, T, …) -> T` | `T` is orderable. At least two arguments. Ignore `null` arguments, like Postgres; the result is `null` only when all are. |

**Date and time functions (decision D21).** They read the clock and the time zone of the run (§7.2). Both runtimes give the same answer (a differential test proves it, in `UTC`, `Asia/Tehran`, `Europe/Berlin` and `America/New_York`). The null rule above applies.

| Function | Signature | Notes |
|---|---|---|
| `NOW()` | `() -> DATETIME` | The instant the run started. Every `NOW()` in one run is the same instant. In SQL it is a bound parameter, never the database's `now()`. |
| `TODAY()` | `() -> DATE` | The date of `NOW()` in the run's time zone. |
| `YEAR(d)`, `MONTH(d)`, `DAY(d)` | `(DATE or DATETIME) -> INTEGER` | A `DATETIME` is read in the run's time zone. |
| `HOUR(t)`, `MINUTE(t)` | `(TIME or DATETIME) -> INTEGER` | A `DATETIME` is read in the run's time zone. |
| `DATE_ADD(d, n, unit)` | `(DATE or DATETIME, INTEGER, TEXT) -> same type as d` | Units `"year"`, `"month"`, `"week"`, `"day"`; and `"hour"`, `"minute"`, `"second"` for a `DATETIME`. Month ends clamp, like Postgres: `DATE_ADD("2026-01-31", 1, "month")` is `2026-02-28` (and `2028-02-29` in 2028). On a `DATETIME`, years, months, weeks and days move the date in the run's time zone and keep the wall-clock time, so one day across a daylight-saving change is still the same time of day. Hours, minutes and seconds move the instant. `n` may be negative. |
| `DATE_DIFF(a, b, unit)` | `(DATE or DATETIME, same type, TEXT) -> INTEGER` | Whole units from `b` to `a`, truncated toward zero: `DATE_DIFF(a, b, "month")` is `1` for `2026-10-02` and `2026-09-01`, and `-1` the other way. A month is whole when the day (and for a `DATETIME`, the time) of `a` has reached that of `b`; so Jan 31 to Feb 28 is `0` months. Days, weeks, months and years on a `DATETIME` count wall-clock time in the run's zone; hours, minutes and seconds count real time. |
| `CAST(dt AS DATE)`, `CAST(dt AS TIME)` | `DATETIME -> DATE`, `DATETIME -> TIME` | In the run's time zone (§5.5). |

The unit must be a text literal from the list for the type of the first argument. Anything else is `call.unknownDateUnit`. A `DATE` and a `DATETIME` do not mix in `DATE_DIFF`: cast one of them first (no implicit coercion).

**Debugging (decision D19).**

| Function | Signature | Notes |
|---|---|---|
| `LOG(value, label?)` | `(V, TEXT?) -> V` | Records the value as a log line and gives the value back unchanged. `V` is any type, `null` too. See §5.3.2. |

Known difference: `UPPER`, `LOWER` and the case-insensitive checks use full Unicode case mapping in the interpreter and the database's simple mapping in SQL. They may differ for a few non-ASCII letters (for example `UPPER("straße")` is `STRASSE` in the interpreter and `STRAẞE` in Postgres, and `LOWER("İ")` has two code points in the interpreter and one in Postgres). Ordinary accented letters (`é`, `É`) agree. Text ordering in `GREATEST`/`LEAST` follows the same rule as `<` on text.

#### 5.3.2 Debugging with `LOG`

`LOG(value)` or `LOG(value, label)` is an **expression**. It records the value and returns it unchanged, so it can wrap any part of a rule without changing the answer: `LOG(2) + 1` is `3`. There is one level only (no `WARN` or `ERROR`).

```
LOG(COUNT(.orders[.status == "cancelled"]), "cancelled") < 5
```

Each call makes one **log entry**: the value, the optional label and the place of the call in the source. The entry goes to the host in two ways: as a `log` event while the run goes on, and in the `logs` list of the run result. A run keeps at most `logEntries` entries (100 by default, D36). Later entries are dropped, the result says `logsTruncated: true`, and the run does not fail.

A log entry is **one line**: `label: value`, or only the value when there is no label. Text is quoted and every newline is written as `\n`, so a logged value can never fake a second log line (D37). The command line prints `file:line:col label: value` on **stderr**, so stdout stays clean for `--json`; `--no-logs` turns it off. On a server, logs are off by default in production, and the docs warn that a logged value may hold personal data (D37).

**What prints and what does not.** `LOG` prints only where the interpreter evaluates it:

- A part that runs as SQL does not print. Inside a query clause, or inside a filter that is sent to the database, `LOG(x)` compiles as plain `x`. The checker gives the warning `call.logInSql` there, and the query still runs.
- The right side of a short-circuited `AND` or `OR` is not evaluated, so its `LOG` does not print.
- A branch of `if`, `switch` or `if!` that is not taken does not print.
- A function body prints each time the function is called.

### 5.4 Subqueries as expressions

A full pipeline query in parentheses is a valid expression, evaluating to a collection or scalar depending on its shape:

```
FROM Customer
WHERE .id IN (FROM Order WHERE .status == "flagged" SELECT .customer_id)
```

**A query used as a scalar needs no `LIMIT 1`.** A query in parentheses that selects one column can stand where a single value goes (a `let` initializer, a comparison operand). It gives its one value. If it returns no row, the value is `null`. If it returns **several rows**, the database refuses it and the run fails (Postgres: "more than one row returned by a subquery used as an expression"). The first row is never taken silently. Add `LIMIT 1` (with an `ORDERBY`) to choose one row on purpose. `IN (subquery)` is the one place a query is read as a set. The checker types the query by its single `SELECT` column and cannot know how many rows it returns.

### 5.5 Casting

Minab does **not** perform implicit type coercion — comparing or combining values of different declared types (e.g. a `TEXT` column against a `UUID`) requires an explicit `CAST`. Two families are not "different types" for this rule: `INTEGER` and `DECIMAL` are one numeric family, and `TEXT` and `CITEXT` are one text family (§7.2). Numbers compare and combine, and texts compare, with no `CAST` (`.total > 100`, `.qty * .price`, `.email == .name`):

```
CAST(<expr> AS <Type>)
```

```
CAST(.id AS TEXT) == rawIdParam
CAST(.total AS INTEGER)
```

`CAST`'s target is always a scalar type (`TypeRef`, §7.2) — casting to a `TupleType` isn't meaningful, so it's not accepted there. A cast is a runtime conversion request, not a guarantee: a widening cast (`INTEGER` → `DECIMAL`) always succeeds, and a cast that can't be satisfied for a given value fails at evaluation time rather than being caught statically — the type checker only verifies the cast target is a valid scalar type, not that every possible input value will convert.

The interpreter and the compiled SQL give the same answer for every cast below (they follow Postgres). `CAST(null AS T)` is always `null`. A cast that fails is the error `eval.castFailed` (`cannot cast "12a" to INTEGER`); in SQL it is the matching Postgres error (invalid text, `22P02`, or number out of range, `22003`).

| From | To | What happens |
|---|---|---|
| `DECIMAL` | `INTEGER` | Rounds half away from zero: `3.5` → `4`, `-3.5` → `-4`, `3.4` → `3`. A result outside the `INTEGER` range fails. |
| `INTEGER` | `DECIMAL` | Exact, always succeeds. |
| `TEXT`/`CITEXT` | `INTEGER` | Spaces around the text are trimmed, then it must be whole digits with an optional sign: `" 12 "` → `12`; `"12a"` and `"12.5"` fail. |
| `TEXT`/`CITEXT` | `DECIMAL` | Spaces are trimmed, then it must be a number (digits, optional point, optional exponent): `"2.50"` → `2.5`; `"2.5x"` fails. |
| `INTEGER` | `TEXT`/`CITEXT` | The digits: `5` → `"5"`. |
| `DECIMAL` | `TEXT`/`CITEXT` | The shortest exact form, with no trailing zeros and no exponent: `2.50` → `"2.5"`, `3.00` → `"3"`. (SQL uses `trim_scale`.) |
| `BOOLEAN` | `TEXT`/`CITEXT` | `"true"` or `"false"`. |
| `BOOLEAN` | `INTEGER` | `true` → `1`, `false` → `0`. |
| `TEXT`/`CITEXT` | `BOOLEAN` | Spaces are trimmed, then, in any case: `true`, `t`, `yes`, `y`, `on`, `1` give `true`; `false`, `f`, `no`, `n`, `off`, `0` give `false` (Postgres also accepts the short forms `tr`, `tru`, `fa`, `fal`, `fals`, `ye`, `of`). Any other text fails. |
| `TEXT`/`CITEXT` | `UUID` | Must be the form 8-4-4-4-12 of hex digits, in any case. The result is in lower case. Any other text fails. |
| `TEXT`/`CITEXT` | `DATE` | ISO 8601 date only: `"2026-10-02"`. A date that does not exist (`"2026-02-30"`) fails. |
| `TEXT`/`CITEXT` | `TIME` | ISO 8601 time, with up to six fraction digits: `"08:30"`, `"08:30:00"`, `"08:30:00.5"`. |
| `TEXT`/`CITEXT` | `DATETIME` | ISO 8601: `"2026-10-02T08:30:00"` or `"2026-10-02 08:30:00"`. A date alone means midnight. The result is an instant (§7.2). A zone in the text (`Z`, `+02:00`) is used. Without one, the text is a wall-clock time **in the run's time zone**: in `Asia/Tehran`, `"2026-10-02 08:30:00"` is `2026-10-02T05:00:00.000Z`. A time that does not exist (clocks go forward) is read as standard time, like Postgres. |
| `DATETIME` | `DATE` or `TIME` | The date part or the time part, **in the run's time zone** (§7.2). |
| `DATE` | `DATETIME` | Midnight of that date in the run's time zone. |
| `DATE`, `TIME`, `DATETIME`, `UUID` | `TEXT`/`CITEXT` | The value as text (a `DATETIME` is `2026-10-02 08:30:00`). |
| `TEXT`/`CITEXT` | `JSON` | The text is parsed as JSON: `"{\"a\": 1}"` → an object. Text that is not JSON fails. |
| `JSON` | `JSON` | Unchanged. |
| `JSON` | `INTEGER`, `DECIMAL` | Only a JSON number converts (a number as above). |
| `JSON` | `BOOLEAN` | Only a JSON boolean converts. |
| `JSON` | `TEXT`/`CITEXT` | Only a JSON string converts, and the result is the text without the quotes: `"plan.pdf"` → `plan.pdf`. A JSON number, boolean, object or array does not convert. |
| any type | the same type | Unchanged. |

Every other pair fails with `eval.castFailed` when the value is converted, for example a `JSON` object to `INTEGER`, a `JSON` number to `TEXT`, or `BOOLEAN` to `DECIMAL`. A `JSON` `null` converts to `null` for every target. An array converts item by item, to an array type. Postgres accepts more text than the table lists (`"tomorrow"` as a `DATE`, a `UUID` without hyphens); do not rely on that: only the forms in the table are the same in both runtimes. A `JSON` value never converts to `DATE`, `TIME`, `DATETIME` or `UUID` (convert its text: `CAST(CAST(.created AS TEXT) AS DATE)`).

### 5.6 `is` / `isnot` — JSON shape testing

`JSON` values (§7.3) can hold any of the six JSON value kinds, and their shape isn't known statically — `is`/`isnot` test it at runtime:

```
<expr> ('is' | 'isnot') ('null' | 'array' | 'object' | 'string' | 'number' | 'boolean')
```

```
if config is object { CAST(config AS JSON) } else { null }
if tags is array { ... }
if x isnot null { ... }
```

Deliberately lowercase and unrelated to `TypeRef` (§7.2) — `is object`/`is array`/etc. describe a JSON value's structural kind, not one of Minab's own column types, and the vocabulary here is exactly the six kinds the JSON spec defines (`null`, `boolean`, `number`, `string`, `array`, `object`), nothing more. `isnot` is one keyword (no space), parallel to `is`, not `is` + `not` as two tokens.

`is null`/`isnot null` aren't only for `JSON` — `x is null` and `x == null` mean exactly the same thing for any expression, not just a `JSON` one (§7.7), and both spellings are equally valid.

A JSON `null` is `null`. `CAST("null" AS JSON) is null` is `true`, and so is `CAST("null" AS JSON) == null`. The two runtimes give the same answer: the SQL form reads a JSON `null` as SQL `NULL` before it tests or compares a `JSON` value.

`is null`/`isnot null` work on **any** expression — `.total isnot null` works exactly like `x isnot null` would. The five other kinds (`array`, `object`, `string`, `number`, `boolean`) test a `JSON` value: a `JSON` column, a `JSON` local or parameter, or a JSON object literal. On an operand whose type is known and is not `JSON`, the answer is known before the program runs, so it is the check error `type.kindTestNeedsJson` (D47):

```
let config: JSON = { theme: "dark" };
config is object         // true (a run-time test)
.metadata isnot array    // fine: .metadata is JSON
.total is number         // ✗ check error: .total is DECIMAL, not JSON
.total isnot null        // fine: a null test works on every type
```

A list literal such as `[1, 2]` has an array type (`INTEGER[]`), not `JSON`, so `[1, 2] is array` is the same check error. When the type of the operand cannot be known, the test runs at run time.

---

## 6. Validation Rules

Validation drops the pipeline **and the keywords** entirely — a bare expression is a complete, executable rule, with no wrapping statement form at all. Minab distinguishes only two flavors, by which sigil the expression uses.

### 6.1 Record-level rules

Use `.` for the whole record being validated:

```
.end_date > .start_date
```

```
COUNT(.orders[.status == "cancelled"]) < 5
```

**Correlated cross-record check** (no declared relation to `Booking` required):

```
.end_date > .start_date AND NOT EXISTS(
    #Booking[. != ^ AND .room_id == ^.room_id
             AND .start_date < ^.end_date AND .end_date > ^.start_date]
)
```

Here `#Booking` opens every row of `Booking` as a scope; `.` inside `[...]` is each candidate booking; `^` reaches back to the booking under validation.

### 6.2 Field-level rules

Use `$` for the value of whichever field the rule is validating. `.` is still available and still refers to the enclosing record, so a field-level rule can reference sibling fields:

```
$ IN ["pending", "shipped", "cancelled"]
```

```
$ >= 0 AND $ <= .customer.credit_limit
```

**Referential integrity check**, using an ad-hoc `#Table` scope:

```
EXISTS(#Customer[.id == $])
```

Note that Minab itself doesn't name *which* field a `$`-based rule belongs to — there's no `field name:` header anymore to say so. That association comes from wherever the rule is attached outside the language (e.g. a column's own validation slot in the surrounding schema), not from anything written in the rule's text. A rule written with `.` (no `$`) is a record-level rule; a rule that uses `$` is implicitly a field-level rule, and the field it's checking is whatever the rule is attached to.

### 6.3 Declarations, and the tail expression

A Minab document is any number of leading `let`/`fn` declarations (and, per §9, assignments, loops, `break`/`continue`), followed by **at most one** trailing statement — a `Query` or a bare validation `Expression` — which is the document's actual result:

```
entry Model:
    (declarations+=Declaration)*
    (tail=MainStatement)?;

Declaration:
    BodyStatement | FunctionDecl;

MainStatement:
    Query | Expression;
```

(`BodyStatement` is defined in §9 — it's the same set of statements shared with function bodies, `let` plus everything from §9.)

`let` keeps its own trailing `;` (it's a distinct statement kind, §7.1); `fn` doesn't need one, since its closing `}` already delimits it. The **tail** — the `Query` or bare `Expression` — never takes a `;`, and there's always at most one, always last. That means a document that's nothing but a single validation rule needs no punctuation at all:

```
.end_date > .start_date
```

```
let threshold: INTEGER = 100;

.total > threshold
```

**Why a bare expression can't also appear earlier, `;`-terminated, before the tail:** an earlier iteration of this design tried exactly that — a bare expression as an ordinary repeatable statement (`Expression ';'`), sitting alongside a separate, optional, un-terminated tail expression of the same shape. That's genuinely ambiguous for a parser: the two share identical leading tokens, and telling them apart requires scanning arbitrarily far ahead to see whether a `;` eventually turns up. Langium's generated parser can't resolve that with the finite lookahead an LL parser uses, and in practice it failed silently rather than raising a clean error. Restricting a bare expression to only ever occur once, in the tail position, removes the ambiguity by construction — there's no second place a bare expression could be mistaken for.

---

## 7. Variables

Minab supports simple named variable bindings — a lightweight way to name a computed or literal value once and reuse it across the rest of a script (queries, `WHERE`/`HAVING` conditions, and validation rules, §6).

### 7.1 Declaration

```
'let' name ':' Type ('=' Expression)? ';'
```

- `name` is any name (§2.3): a plain name in any language, or a backtick name.
- `Type` is one of the logical types listed in §7.2 — a domain-level vocabulary, not tied to any particular storage backend.
- The initializer is optional at declaration time, but if present may be **any expression** — a literal ("hard-coded"), a sigil-based expression (`.field`, `#Table[...]`), an aggregate/function call, or a full subquery. There's no separate syntax for "hard-coded" vs. "computed" values — both are just `Expression`; the difference is only in what the expression happens to be.
- Like every other statement (§6.3), a `let` ends in `;`.
- A name may be declared by `let` only once in the same scope (the top level, one function body, one block or loop body). A second `let` with the same name there is the error `scope.duplicateLet`; to change the value, assign with `=` (§9.3). An **inner** block may declare the name again: it shadows the outer one inside that block, and the outer value is back after it.

```
let min_amount: DECIMAL = 100.00;

let flagged_statuses: TEXT[] = ["flagged", "under_review"];

let top_customer_id: UUID = (
    FROM Order
    GROUPBY .customer
    SELECT KEY.id
    ORDERBY SUM(.total) DESC
    LIMIT 1
);
```

### 7.2 Type domain

Minab's scalar types are a small, storage-agnostic vocabulary — behavioral categories, not domain labels. What matters to Minab is what operations a value supports (arithmetic, ordering, case-sensitive vs. case-insensitive equality, JSON shape-testing), not what the value represents. A real schema may have many more domain-specific field concepts than this table — all of them reduce to one of the types below, and that reduction is fetched externally (via the scope provider, the same channel that resolves table/column metadata and `ref` nullability, §7.7), never written into Minab's own grammar.

| Type | Behavior |
|---|---|
| `TEXT` | Case-sensitive string. |
| `CITEXT` | Case-insensitive string. |
| `INTEGER` | Whole numbers. |
| `DECIMAL` | Numbers with a fractional part. |
| `BOOLEAN` | `true`/`false` only. |
| `DATE` | A calendar date, no time component and no time zone. |
| `TIME` | A time of day, no date component and no time zone. |
| `DATETIME` | An instant, like Postgres `timestamptz`. It is the same moment everywhere; it shows as a date and a time only when it is read in a time zone. |
| `UUID` | An opaque identifier — equality only, no ordering. |
| `JSON` | Structured data of unknown shape — test it with `is`/`isnot` (§5.6) before treating it as one kind or another. |
| `USER` | One person of the workspace, a record of the host's directory. It compares only with another `USER` (§7.8). |
| `USERGROUP` | A set of users: no order, no duplicates, never `null` (§7.8). `USER[]` is an array, not a set. |

`USER` and `USERGROUP` are words of the type position only. A column, a `let`, a parameter or a table may still be called `USER` or `USERGROUP`, as in Minab 1.0 (§2.3).

**Text family.** `TEXT` and `CITEXT` are one family: they compare with each other, and with text literals and parameters, with no `CAST`, for `==`, `!=`, `<`, `<=`, `>`, `>=`, `IN` and `LIKE`. When either side is `CITEXT`, the comparison ignores case: `.email == "Ada@Example.COM"` is `true` for `ada@example.com`, and so is `.name == .email` when the texts differ only in case. When both sides are `TEXT`, the comparison is case-sensitive. Case is folded with Unicode lower-casing; for a few non-ASCII letters this can differ from the database (see the note under §5.3.1). The SQL compiler casts the `TEXT` side to `citext` (`$1::citext`), because Postgres would compare `citext = text` as plain text.

**`LIKE`.** The pattern uses Postgres's default rules, in both runtimes: `%` matches any run of characters (also none), `_` matches exactly one character (one Persian letter is one character), and `\` makes the next character plain, so `\%` matches a percent sign. Inside a Minab string, write a backslash as `\\`: `.code LIKE "50\\%"` matches `"50%"` and not `"500"`. `LIKE` is case-sensitive for `TEXT` and ignores case when either side is `CITEXT`. A pattern that ends with an unescaped `\` is an error, as in Postgres: the error comes only when the matcher reaches that `\` (so `"Hello" LIKE "Hello\\"` is `false`, and `"Hello!" LIKE "Hello\\"` fails).

Any type may be suffixed with `[]` to form an array — `INTEGER[]`, `UUID[]` — since function parameters (§8) need arrays of arbitrary element types.

**Dates, times and the time zone of a run (decision D21).** Every run has a time zone from the host's clock port: an IANA name such as `Asia/Tehran`, `UTC` by default. A host such as Shamsine passes the user's zone. A `DATETIME` is read in this zone when a program asks for its parts (`YEAR`, `HOUR`, `CAST(... AS DATE)`, §5.3.1), and never otherwise. Values cross JSON as ISO 8601 text: a `DATE` as `"2026-10-02"`, a `TIME` as `"08:30:00"` (with an optional fraction), a `DATETIME` as UTC with milliseconds, `"2026-10-02T08:30:00.000Z"`. A value from the data port is read by its column type: a `DATETIME` may arrive as a `Date` or as the text Postgres prints (`2026-10-02 08:30:00+00`) and becomes the ISO text above, which sorts like time, so `.paid_at < NOW()` compares instants. A `DATE` that arrives as a `Date` is read as its UTC date. Jalali (Persian) calendar display is the host's job, not Minab's.

**Exact numbers.** A `DECIMAL` is exact, as Postgres `numeric` is: `0.1 + 0.2 == 0.3` is `true`, in the interpreter and in the compiled SQL. A number literal with a fractional part (`0.30`) is a `DECIMAL`; one without (`30`) is an `INTEGER`. `INTEGER` with `INTEGER` stays `INTEGER`; a mix is `DECIMAL`. An `INTEGER` is a whole number from -9,007,199,254,740,991 to 9,007,199,254,740,991. A result outside that range is an evaluation error, `eval.integerOutOfRange`, never a silently wrong value. Use `DECIMAL` for larger numbers.

A `DECIMAL` result leaves Minab as a **string** in its shortest exact form, with no exponent and no trailing zeros: `"0.3"`, `"170"`. This holds for run results, `--json` output and parameters bound to SQL. An `INTEGER` stays a number. Numbers inside a `JSON` value stay JSON numbers. A host that reads a `DECIMAL` result should parse the string with a decimal library, not with `parseFloat`.

**Nullable types.** A trailing `?` marks a type as nullable — it can hold `null` in addition to its ordinary values. `?` can appear in **two independent positions**: right after the base type (before any `[]`), and right after the `[]` suffix (if present) — because "can this element be null" and "can the whole column be null" are two separate questions once arrays are involved:

| Type | Meaning |
|---|---|
| `INTEGER` | Never `null`. |
| `INTEGER?` | A nullable integer — either an integer or `null`. |
| `INTEGER[]` | An array of integers; the array itself is never `null`, and neither are its elements. |
| `INTEGER[]?` | The *column* can be `null`, or else an array of (non-`null`) integers. No `null` among the elements. |
| `INTEGER?[]` | Always an array (never `null` itself), but its individual elements can be `null`. |
| `INTEGER?[]?` | The column can be `null`, or an array whose elements can also individually be `null`. |

Assigning `null` to a non-nullable type is a **semantic** check, not a grammar one — `let x: INTEGER = null;` parses without complaint (`null` is an ordinary `NullLiteral`, a valid `Expression`, valid anywhere a `let` initializer is), and is rejected during the same immediate literal-initializer check that already catches `let x: INTEGER = "hello"` (§12 item 8) — a `NullLiteral` node satisfies a `TypeRef` only when that `TypeRef`'s relevant `?` (base or array, matching where the `null` would apply) is present. List-literal elements are checked the same way against the *base* type's nullability: `let arr: INTEGER[]? = [1, null, 3];` fails (elements are plain `INTEGER`, not nullable) where `let arr: INTEGER?[]? = [1, null, 3];` succeeds.

`?` applies to `TypeRef` only, not `TupleType` — a tuple's own nullability (`(INTEGER, TEXT)?`) isn't supported yet; each tuple *element*'s type could independently take a `?` if it's a `TypeRef`, e.g. `(INTEGER?, TEXT)`, since `TupleType`'s elements are just `Type`s.

### 7.3 `JSON` values

A `JSON`-typed variable can hold either a JSON object or a JSON list:

```
let config: JSON = { theme: "dark", retries: 3, tags: ["a", "b"] };

let tags: JSON = ["alpha", "beta", "gamma"];
```

Object literals use `{ key: value, ... }`, where `key` is a bare identifier or a string. An identifier key can also be written **without** a value — `{ someField }` — as shorthand for `{ someField: someField }`, referencing an in-scope `let` name of the same spelling via ordinary `NameRef` resolution (§7.4); a string key always needs an explicit `: value`, since there's no identifier to fall back to:

```
let someField: INTEGER = 5;
let someObject: JSON = { someField, anotherField: 10 };
// same as: { someField: someField, anotherField: 10 }
```

List literals reuse the existing `[expr, ...]` list syntax (§5.2) — the same syntax already used for `IN` lists, so a nested array inside a JSON object (like `tags` above) works without any extra grammar.

Since a `JSON` value's shape isn't known statically, check it with `is`/`isnot` (§5.6) before treating it as one kind or another:

```
if config is object { config } else { {} }
```

### 7.3.1 Keys of a `JSON` value

A `JSON` value can be read, not only tested. This is how a program reads a field such as a location, an address or an attachment, which a host stores as `JSON`. Here `metadata` and `tags` are `JSON` columns:

```
CAST(.metadata.lat AS DECIMAL) > 35.7
CAST(.metadata.attachment.size AS INTEGER) < 5000000
CAST(.metadata["file name"] AS TEXT) == "plan.pdf"
COUNT(.metadata.sessions) > 0
.metadata.sessions[0].userId isnot null
.tags[0] is string
```

A `JSON` host input has keys too: with `url: JSON`, `CAST(url.tab AS TEXT) == "details"` checks and runs.

- **A key** is `.name`, the same syntax as a column. It works on a `JSON` column, a `JSON` variable or parameter, a `JSON` host input (so `url.tab` works) and on the result of another key (`.location.address.city`). A name with a space or a symbol is written in backticks (§2.3).
- **A text key** is a `TEXT` or `CITEXT` expression inside `[...]`: `.attachment["file name"]`. The text can be a literal, a `let` name, a host input, or an expression made of those. Inside `[...]` a bare `.` is the element (§3.2), not the record, so `.attachment[.label]` is the error `type.columnNeedsTable`.
- **A position** is `[n]` (§3.5): `.timeTracking.sessions[0].userId`. Only an array has positions. `[n]` on an object, a number, a text or a missing value is `null`.
- **The type** of every key access is `JSON?`, whatever is stored under it. To compare it, convert it with `CAST` (§5.5): `.location.lat > 35` is an error (`JSON` is not orderable), and so is `.location.lat == 35` (`type.implicitCoercion`). `is` / `isnot` (§5.6) work on a key without a cast.
- **The null rule.** A key that is not there, a key of a value that is not an object (a number, a text, an array, `null`), a position past the end, and a JSON `null` are all `null`. Reading never fails at run time. Only the key itself is looked up: `.attachment["constructor"]` is `null` when the object has no such key.
- **Count.** `COUNT(x)` of a `JSON` value is the number of elements of an array, and `0` for anything else, including a missing key and `null` (§5.3.1).
- **Cast.** `CAST(key AS ...)` follows §5.5: the kind in the `JSON` value must fit the target, or the run fails with `eval.castFailed`. A missing key or a `JSON` `null` casts to `null`.
- **Both runtimes agree.** The interpreter reads the value in memory; in SQL a key is the `jsonb` operator `->` (a JSON `null` is read as SQL `NULL`), and a cast checks `jsonb_typeof` first, so the same program gives the same answer.
- **What is not here.** Writing into a `JSON` value by key is §9.3 and §10 (`|=`, `:|`, `JSON` arrays); a key cannot be assigned. The shape of a `JSON` value is still not declared in the schema: no key is checked against a list of known keys.

### 7.4 Using variables

Once declared, a variable is referenced by its bare name — the same `NameRef` production used for any other identifier — anywhere an expression is valid: in a pipeline clause, or inside a validation rule (§6).

```
let min_amount: DECIMAL = 100.00;
let flagged_statuses: TEXT[] = ["flagged", "under_review"];

FROM Order
WHERE .total >= min_amount AND .status IN flagged_statuses
SELECT .id, .total
```

```
let max_cancellations: INTEGER = 5;

COUNT(.orders[.status == "cancelled"]) < max_cancellations
```

### 7.5 Scope

A variable is bound for the remainder of the script from its declaration onward (top-level, sequential — like the statements in §6.3). It is **not** part of the scope stack described in §2.2: it doesn't push onto or interact with `.` / `^` / `#alias` resolution, and it can't be shadowed by a table alias or vice versa. Referencing a variable before its declaration, or declaring the same name twice in the same scope, is a semantic error rather than a parse error — the grammar alone doesn't enforce this (§7.1; an inner block may shadow).

### 7.6 Tuples

A tuple type is a fixed-size, ordered group of types, written in parentheses — **at least two** elements, comma-separated:

```
'(' Type (',' Type)+ ')'
```

```
let point: (INTEGER, INTEGER) = (3, 4);
let labeled: (TEXT, DECIMAL) = ("shipping", 12.50);
```

`Type` is now the umbrella covering both a `TypeRef` (§7.2's logical types) and a `TupleType`, so tuples nest freely — `(INTEGER, (TEXT, BOOLEAN))` is a valid type — and are usable anywhere a type is written: a `let`, a function parameter, or a function's return type (§8.3).

**Literals** reuse ordinary parenthesized grouping: `(expr, expr, ...)`. A single expression in parens, `(3 + 4)`, stays plain grouping — a tuple literal always needs at least one comma, matching the type's two-element minimum. This is safe to parse because the parser only needs to check for a `,` immediately after the first expression finishes, not scan arbitrarily far ahead the way the earlier tail-expression ambiguity (§6.3) would have required.

**Access** is positional, using the same brackets already used for collection filtering (§3.2), but with a literal index instead of a predicate:

```
point[0]   // 3
point[1]   // 4
```

This is a distinct grammar production (`TupleAccess`, keyed to a literal `NUMBER` immediately inside `[...]`) rather than a reuse of collection filtering's `FilterAccess` — `point["x"]` or `point[.field]` fail to parse as tuple access at all, since only a bare number is accepted there. What the grammar can't rule out: whether that number is a valid index for the tuple's actual size (`point[5]` on a 2-tuple), or whether the receiver is even tuple-typed to begin with — both are semantic checks, in the same category as the other type-checking rules in §12.

### 7.7 Null semantics

Two rules, both settled:

**1. `.field` traversal through a `null` `ref` propagates `null`, unconditionally.** `.customer.country` evaluates to `null` if `.customer` (a `ref(Customer)`) is itself `null` — not a runtime error, and not something that needs an opt-in operator (there's no separate "safe navigation" `?.` — every `.field` access already behaves this way). This propagates through an arbitrarily long chain: if `.a` is `null`, `.a.b.c` is `null` regardless of what `b`/`c` would otherwise resolve to, since each step in the chain inherits the `null` from the one before it. This holds **regardless of what the real schema says** — even a `ref` whose foreign key is `NOT NULL` in the actual database still propagates defensively if it's somehow `null` at runtime (bad data, a bug upstream); Minab doesn't distinguish "an expected `null`" from "a `null` that violates a schema guarantee." The schema's `NOT NULL` fact only sharpens *static typing* (see below), never *runtime* behavior.

**Static nullability comes from the real schema, not from anything written in Minab.** Minab has no schema-declaration syntax of its own — `scalar`/`ref(Table)`/`collection(Table)` (§3) are descriptive terms for how the type-checker interprets fields it looks up externally (the real schema, whatever backend it lives on, §7.2), fetched the same way any other cross-reference resolves, via Langium's **scope provider**. That's also where a `ref`'s actual `NOT NULL` status comes from: the type-checker asks the scope provider, per relation, whether the underlying foreign key is nullable, and types `.field` traversal through that `ref` as nullable only when the real schema allows it — not uniformly for every `ref` regardless of the actual constraint. This is exactly the same channel that already resolves table names and column types, so it's not a new integration point, just one more fact read off metadata already being fetched. `collection` fields are assumed never `null` themselves (an empty relation is an empty collection, not a `null` one) — only `ref` is affected by this rule.

**2. `==`/`!=` against `null` use ordinary equality, not SQL's three-valued logic.** `x == null` is exactly `x is null` (§5.6) — a definite `true` or `false`, never an unknown/neither-true-nor-false result the way SQL's `x = NULL` famously is. Both spellings are valid and mean the same thing; neither is preferred over the other.

The natural reading of this — stated here as an explicit generalization, not something separately confirmed — is that Minab treats `null` as an **ordinary comparable value** for `==`/`!=` in general, not just when the literal keyword `null` appears in the source. Two nullable expressions that both happen to be `null` at runtime are `==`-equal to each other (`null == null` is `true`), the same way two non-`null` values of the same value are equal. This is a deliberate departure from SQL, not an oversight — SQL's three-valued logic exists specifically so `NULL = NULL` reads as "unknown, since neither value is known," which Minab doesn't adopt.

**3. `null` is only a valid operand for `is`/`isnot`/`==`/`!=` — nothing else.** Ordering comparisons (`<`, `>`, `<=`, `>=`) and `LIKE` against `null` are a **semantic error**, not `false` and not an unknown/three-valued result — `null` simply isn't an operand those operators accept. This is a validation-phase check (§12 item 8's category), since the grammar has no way to know an operand's runtime nullability from parsing alone; `.total < null` parses fine and is rejected during type-checking.

`IN` is the one place `null` is *always* fine to include, precisely because `IN` is defined as repeated `==`: `x IN [a, b, null, c]` means `x == a OR x == b OR x == null OR x == c` — and since `==` accepts `null` on either side, so does the `IN` it's built from. This holds however the right-hand collection is written — a literal list, a subquery, an `#Table[...]` — since the underlying per-element check is always `==`, never an ordering comparison.

```
.status IN [null, "flagged"]           // fine — same as: .status == null OR .status == "flagged"
.total < null                          ✗ semantic error — < doesn't accept null as an operand
.description LIKE null                 ✗ semantic error — LIKE doesn't accept null as an operand
```

**A `null` value at run time (D46).** Rule 3 is about the *literal* `null`. A nullable value (a nullable column, a `ref` through an empty link, a variable) can still be `null` when the program runs. Then:

- **Arithmetic gives `null`.** `+`, `-`, `*`, `/`, `\`, `%` and unary `-` with a `null` operand give `null`. This comes before any other check, so `null / 0` is `null`, not a division error. The result type is nullable when an operand is nullable. Text `+` already works like this, and so do the built-ins.
- **A comparison is always `true` or `false`.** `<`, `<=`, `>`, `>=` and `LIKE` with a `null` operand give `false`, as `==` already is never unknown (rule 2). So `NOT (.n < 5)` is `true` when `.n` is `null`.
- **`IN` is never `null`**, because it is repeated `==`: `null IN [1, null]` is `true`, `4 IN [1, null]` is `false`, and `NOT (x IN …)` is the plain opposite. The same holds for a subquery on the right: `.customer_id IN (FROM Customer WHERE .vip SELECT .id)`.

The interpreter and the compiled SQL give the same answer. SQL is three-valued, so the compiler writes these forms in a way that never gives `NULL` (for example `COALESCE(a < b, FALSE)`, and `IS NOT DISTINCT FROM` for `IN`). In a `WHERE`, `HAVING` or filter condition, `NULL` and `false` drop the same rows, so there the compiler may keep the plain form.

```
// .n is INTEGER? and null in this record, .t is TEXT? and null, .a is 4
.n + .a                  // null
-.n                      // null
.n / 0                   // null (no division-by-zero error)
COALESCE(.n, 0) + .a     // 4
.n < 5                   // false
.n >= 5                  // false
NOT (.n < 5)             // true
.t LIKE "a%"             // false
.n IN [1, null]          // true
.a IN [1, null]          // false
.n < null                // ✗ check error, as before (rule 3)
FROM Item WHERE .n < 5 SELECT .id    // a row with a null n is not returned
```

### 7.8 Users and groups

A workspace has people. Minab gives them two types, two sigils and a few operators, so a rule can say who may do something. The types, the names and the operators are part of the language. The people and the groups themselves come from the host (§8.7). This section is about what a program may write and how it is checked. Running such a program is not part of this section: it needs the host's directory.

**Types.** `USER` is one person of the workspace. It has the columns of the host's directory (`.id`, `.name`, `.email` …) and the workspace's own attributes. `USERGROUP` is a set of users: no order, no duplicates, never `null` (an empty set is empty). `USER?` may be `null`. `USER[]` is an array of users, not a set; `CAST(list AS USERGROUP)` turns it into a set.

```minab
let me: USER = @currentUser;
let sales: USERGROUP = @@Sales;
let n: INTEGER = COUNT(sales);
```

A `USER` compares only with a `USER` (`==` and `!=`). `.owner == "usr_x"` is the error `type.userComparedToText`. Write `.owner.id == "usr_x"`, or compare two users.

**Names with a sigil.** `@name` is a special user, `@@name` is a group. After the sigil comes a name (§2.3): a plain name or a backtick name, such as ``@@`Sales team` ``. It is never a text, a variable or an expression. To look a user or a group up by a value, the host provides functions (for example `findUser(key)` and `findGroup(name)`). A name that does not exist is an error with the closest names (§8.7).

**Set operators.** The operands are `USERGROUP`. A `USER` or `USER?` counts as a set of one user (an empty `USER?` is the empty set). Anything else is the error `type.setOperandType`.

| Operator | Meaning |
|---|---|
| `A + B` | union: every user of A and of B |
| `A - B` | the users of A that are not in B |
| `A & B` | the users in both |
| `A \| B` | the users in exactly one of the two (not in both) |
| `!A` | everyone except A |

```minab
@@Sales + @@Support - @@Interns
@@Sales & @@Support
@@Sales | @@Support
!@@Contractors
```

`A + B & C` is `A + (B & C)`, and `!A & B` is `(!A) & B`. `!` works only on a `USERGROUP` or a `USER`. On a `BOOLEAN` it is the error `type.complementNeedsUsers`, and its message says to use `NOT`.

**Membership and size.** `IN` with a `USERGROUP`, a `USER` or a `USER?` on the right needs a `USER` on the left, else `type.inNeedsUser`. A `USER` on the right is a set of one, so a route that gives one person today can give a group tomorrow without changing the rules that call it. `COUNT`, `EXISTS`, `ALL` and `ANY` work on a `USERGROUP` as on any collection.

```minab
@currentUser IN @@Managers
@currentUser IN @@Sales + @@Support - @@Interns
COUNT(@@Sales)
EXISTS(@@Sales[.role == 'admin'])
```

**Filters.** A `USERGROUP` is typed as a collection of the directory's `USER` records, so the filter `[…]`, `.field` on the whole set, and the rules of §3 apply with no new rule. `.` inside the filter is each user, with the typed columns of the directory. `.field` on a set gives the values of all its users. `.members` on a set of groups gives the union of their members, as one `USERGROUP`.

```minab
@@ActiveUsers[.email LIKE '%@gmail.com']
@@everyone[.role == 'member' AND .name LIKE 'A%']
```

**Attributes with a scope.** An attribute of a workspace is a column under its bare name (`.department`). An attribute of another scope has the scope in its name, for example `person:city`, so it is read with a backtick name (§2.3). No new syntax is needed.

```minab
@@everyone[.department == 'IT' AND .`person:city` == 'Marand']
.owner.`platform:employeeNo` == 'E-1042'
```

**Host functions.** Everything that looks a person up or follows a route is a host function, with a name that has a lowercase letter (§8.7).

```minab
@currentUser IN teamLeader(.owner)
single(@@ActiveUsers[.name == 'Sara'])
findUser('sara@example.com')
groupsOf(@currentUser)['team' IN .tags].members & @@TeamLeaders
```

**Compatibility.** `USER` and `USERGROUP` are type words, but a Minab 1.0 program can still use them as names: `.USER`, `let USER: TEXT = "a";` and `FROM USER` mean what they always did.

---

## 8. Functions

Minab supports user-defined functions: a named, reusable computation with **mandatory** parameter and return types. Every function is implicitly **asynchronous** — there is no synchronous function variant and no `async` keyword, since `fn` always means async. A user-defined function is called by its name — `name(arg, ...)` — the same way as a built-in aggregate or predicate function (`SUM`, `COUNT`, `EXISTS`, etc., §5.3). A function name needs a lowercase letter and built-in names are ALL UPPERCASE, so the two never collide (§5.3). The call is implicitly awaited: `name(...)` evaluates, as an expression, to the function's resolved value — never to a pending value the caller has to unwrap separately.

### 8.1 Declaration

```
'fn' name '(' (param (',' param)*)? ')' ':' ReturnType '{' statement* MainStatement? '}'
```

```
fn cumulativeAdd(inputs: INTEGER[]): INTEGER {
    ...
}
```

- Every parameter must declare a type (`name: TYPE`); there's no untyped or inferred parameter.
- The return type is likewise mandatory, written after the parameter list with `:`.
- There's no `return` keyword. A function's body ends the same way a top-level document does (§6.3): a mandatory trailing **tail** — a `Query` or a bare `Expression`, with no `;` — is the function's result. See §8.2.

### 8.2 Body

A function body may contain local variable declarations (`let`, §7) and any of the other `BodyStatement` forms (assignment, call statements such as `LOG(x);`, loops, `INSERT`/`UPDATE`/`DELETE`, §9–§10), followed by exactly one trailing tail — either a bare expression or a full `FROM` pipeline — which is the function's return value:

```
fn discountedTotal(orderId: UUID, rate: DECIMAL): DECIMAL {
    let base: DECIMAL = (
        FROM Order
        WHERE .id == orderId
        SELECT .total
    );
    base - (base * rate / 100)
}
```

```
fn processOrder(orderId: UUID): BOOLEAN {
    let valid: BOOLEAN = (
        FROM Order WHERE .id == orderId SELECT .status == "pending"
    );
    valid
}
```

A function can also end in a `Query`, so its "return value" is a table rather than a scalar — see §8.6 for what its declared return type must be in that case:

```
fn cancelledOrdersFor(customerId: UUID): JSON {
    FROM Order
    WHERE .customer.id == customerId AND .status == "cancelled"
    SELECT .id
}
```

The tail (whether a `Query` or a bare expression) takes any `Expression`/`Query` shape — a literal, a sigil expression, a call, a subquery, or a full pipeline — exactly like a variable initializer (§7.1) already allows for `let`. Parameters (`orderId`, `rate` above) and any locally-declared `let`s are referenced the same way a top-level variable is: by bare name via `NameRef`.

A function body ends in **exactly one tail** as its result. What the grammar doesn't enforce is that the tail is actually *present*: it's grammatically optional, even though the declared return type is mandatory, so a function with no tail would have nothing to satisfy that type. Requiring a tail whenever a return type is declared is therefore a semantic check, not a parse-time one — same category as the type-checking rules in §12.

**`yield` has been retired.** An earlier iteration of this design let a function body emit any number of `yield <expr>;` statements ahead of its tail, intended as some kind of intermediate/progress value distinct from the final result — but what a call `name(...)` should actually produce when a function both `yield`s and has a tail was never resolved (see the now-closed discussion in §12 item 9's history), and Minab has no iterator/generator protocol yet for a caller to actually consume a sequence of yielded values against. Rather than keep a keyword whose call-site semantics were undefined, `yield` and `YieldStatement` have been removed from the grammar entirely. It may come back once iterators are designed properly, but as a different mechanism built for that purpose — not a re-add of this same form.

### 8.3 Types

Parameter and return types are drawn from the same type domain as variables (§7.2), including array types: any base type may be suffixed with `[]` — `INTEGER[]`, `DECIMAL[]`, `UUID[]`, and so on — and tuple types (§7.6):

```
fn swap(a: INTEGER, b: INTEGER): (INTEGER, INTEGER) {
    (b, a)
}
```

### 8.4 Calling a function

A call to a user-defined function is written `name(arg, ...)`, like a built-in call. The name must be a `fn` declared in the program (§5.3), a host function (§8.7) or a stored function (§8.8); any other name that is not a built-in is the error `unknown function "name"`:

```
FROM Customer
SELECT .id, cumulativeAdd(.orders.total) AS lifetime_total
```

```
discountedTotal(.id, .discount_rate) <= .total
```

`name(...)` is a `CallExpression` (§11), so it chains with the ordinary postfix operators like anything else — `getPrimaryContact(.id).email`, `recentOrders(.id)[.status == "shipped"]`, and so on.

**Inside a query.** A query is one SQL statement, so a user function called in a query clause (`WHERE`, `SELECT`, `GROUPBY`, `HAVING`, `ORDERBY`, `ON`) is copied into the SQL: its body is compiled in place, and each parameter is replaced by the argument. This works for a **simple function**: a body that is one expression, with no statements (no `let`), no recursion (direct or through other functions), no host function (§8.7), no query, and no read of the record: no `.`, `^` or `#alias` (inside a query, `.` would mean the query's row, so the function's meaning would change). A `.` inside a `[...]` filter of the body is that filter's element, so it is fine. For example, `fn net(t: DECIMAL): DECIMAL { t * 0.9 }` in `WHERE net(.total) > 100` becomes `WHERE ("Order"."total" * 0.9) > 100`. Any other user function in a query clause is the check error `query.functionNotInlinable`, which names the reason. Call such a function outside the query, or simplify its body. A call outside a query is not affected: the interpreter runs the function.

A function may also call itself or another function in the same way, including **recursively**, and regardless of where the other function is declared in the file (so mutual recursion between two functions is allowed too).

### 8.5 Scope

A function's parameters and its own local `let`s are scoped to its body. In addition, a function body can read `let` variables declared **outside** it — at the top level of the script, or (for a nested function) in an enclosing function — the same way a closure captures its surrounding bindings. A parameter or local `let` with the same name as an outer one shadows it within the function body.

### 8.6 Query-tailed functions return `JSON` (resolved — §12 item 11)

A function's declared return type (§8.3) is always a single logical type — built for describing one scalar column — but its tail can be a `Query` (§8.2), which produces a table, possibly many rows. Rather than inventing a separate "table return type" syntax, a `Query`-tailed function's result is simply `JSON`: a JSON array of whatever its `SELECT` produces, one array element per row.

- `SELECT *` → a `JSON` array of objects, one per row.
- `SELECT <single column>` → a `JSON` array of that column's value type.

A `Query`-tailed function must therefore declare its return type as `JSON` — declaring anything else (`UUID`, `INTEGER`, ...) for a `Query`-tailed body is a semantic error, checked once at the `FunctionDecl` itself, not per call site:

```
fn cancelledOrdersFor(customerId: UUID): JSON {
    FROM Order
    WHERE .customer.id == customerId AND .status == "cancelled"
    SELECT .id
}
// cancelledOrdersFor(x) : JSON — a JSON array of UUIDs (one per cancelled order)

fn recentOrders(customerId: UUID): JSON {
    FROM Order
    WHERE .customer.id == customerId
    SELECT *
    ORDERBY .placed_at DESC
    LIMIT 10
}
// recentOrders(x) : JSON — a JSON array of order objects
```

A function whose tail is a plain `Expression` (not a `Query`) is unaffected by this rule — it's scalar-valued exactly as declared, same as always. Because the result is `JSON`, consuming it further needs the ordinary `is`/`isnot` shape-testing rules (§5.6) — e.g. `is array` — the same as any other `JSON` value; there's no separate "query-result" type the checker treats specially beyond this.

### 8.7 Host functions and host inputs

A program can use names that **the host** gives it. The host declares them once, with types, when it creates the runtime (`createMinab`). Minab source never declares them.

- **A host input** is a typed, read-only name, such as `currentUser` or `url`. Its type is a scalar, an array, a record of typed fields, a record of a table of the schema, or a list of such records (see "Host inputs that follow the schema" below). A program reads it by its bare name, and the host gives the value for each run. A declared input with no value is a run error (`eval.missingInput`).
- **A host function** is a typed function that the host implements, such as `fxRate(from: TEXT, to: TEXT): DECIMAL`. A program calls it like any other function: `fxRate("EUR", .currency)`. It runs in the interpreter only. The SQL compiler never turns a call to it into SQL (`compile.hostFunctionInSql`). The host may mark a function `local` when it is safe to run in a browser. A program that uses a function that is not `local` needs the server.

```
.owner_id == currentUser.id OR "admin" IN currentUser.roles OR .total * fxRate("EUR", .currency) > 1000
```

**Names.** A host function name needs at least one lowercase letter, like a user `fn` (§5.3, decision D10). The same rule holds for a host input name. The runtime checks this when the host declares them, and the host developer gets a clear error. A `fn`, a `let` or a parameter may not reuse a host input name or a host function name (`scope.nameIsHostName`, decision D11). A host input is read-only: assigning to it, or to a field of it, is an error (`scope.assignToInput`).

```
let currentUser: TEXT = "x";      // error: "currentUser" is a host input
```

**Users and groups.** The host may also give a program, for each place a program runs in (the rule context):

- **Special users**: a list of `{ name, type }`, with `type` `USER` or `USER?`. These are the only names `@name` may take. A name that is not in the list is `scope.unknownSpecialUser`, with the closest names as suggestions. A place that can lack a user (a flow started by a schedule) declares it `USER?`.
- **Group names**: the names of the workspace's groups. A name after `@@` that is not in the list is `scope.unknownGroup`, with the closest names. When the host gives no list, `@@` names are not checked here: the host checks them when it saves.
- **The directory**: the columns of the two record types `USER` and `GROUP` (`directory.user` and `directory.group` of the schema). Without a list the fixed columns are used: `id`, `name`, `email`, `phone`, `language`, `timeZone`, `role`, `kind`, `joinedAt` for a `USER`, and `id`, `name`, `tags`, `kind`, `members` for a `GROUP`. A column that holds a user is a `ref` to `USER`, and a column that holds a set of users is a `collection` of `USER`. The two types have no table name, so a program cannot reach them with `#Table` or `FROM`.
- **Host functions with these types.** A host function may take and return `USER`, `USER?`, `USER[]`, `USERGROUP`, `GROUP`, `GROUP?` and `GROUP[]`, for example `findUser(key: TEXT): USER`, `single(set: USERGROUP): USER` or `groupsOf(u: USER): GROUP[]`. Minab's core adds none of them as built-ins. `USERGROUP` is never `null`, so `USERGROUP?` is refused when the host declares the function.

A host input is never a `USER` by itself: use a special user. A **field of an object** input may be a user (below).

**Host inputs that follow the schema.** A host declares an input with one of these forms. A program writes nothing new: it reads each of them with `.name`, as it reads any record.

- **A record of a table**: the string `#Order` (the table's name after `#`; `#Order?` may be `null`). A program reads `request.amount`, `request.customer.name` and `request.approver.email` as it reads `.` in a rule on `Order`: the columns, links and users of the schema, with the same types and the same diagnostics (`scope.unknownColumn` for a column the table does not have). A read of a column is local. A read through a link is a keyed lookup through the data port, as for `.`, so the program needs the server. The host gives the value as the record of that table, with the key of each link (`customerKey`) as it does for `.`. A table that is not in the schema is a declaration error.
- **A list of records**: `#Order[]`. A program reads it like a collection: `COUNT(items)`, `SUM(items.amount)`, `items[.amount > 100]`, `"paid" IN items.status`, `loop o in items { ... }`. The list is held **in memory**: it is never SQL and never reads the table `Order`, and the SQL compiler refuses a program that uses it. A link of the records of a list is followed only inside the filter or the loop that reads it (`items[.customer.name == "Ada"]`); `items.customer` is a run error, not a quiet `null`.
- **Objects inside objects**: a field of an object input may be another object, `#Order`, or `#Order[]`, for example `{ steps: { managerApproval: { approver: 'USER', comment: 'TEXT?' } } }`. The input object is level 1, and objects may sit inside each other up to **4 levels**, else the host's declaration is an error. Use `JSON` for data that has no fixed shape. A flat object of scalar words declares, types and runs as before.
- **Users in a host input**: a field of an object may be `USER`, `USER?` or `USER[]`. The columns of such a value are the directory's (`steps.managerApproval.approver.email`), and a program that reads one needs the directory port. `USER[]` is a set of users, like a column that holds users. A user is never a top-level input.

A name that is a keyword of the language (`by`, `from`, `loop`) is a fine field name, but a program writes it in backticks (``steps.managerApproval.`by`.role``, §2.4).

The host gives a value for the whole declaration. A missing part of it (an object, a record that is not `?`, a list, a user that is not `USER?`) is the run error `eval.missingInput`, and its `path` param says which part (`steps.managerApproval`). A missing scalar field reads as `null`, as before.

**The parts of an input a program reads.** `analysis.inputs` names the host inputs. `analysis.inputReads` lists the **dotted paths** the program reads from them, sorted, with no repeat: `request.amount`, `request.customer.name`, `steps.managerApproval.comment`. A list used whole is its name (`items`), the fields a filter reads of its rows count under it (`items.amount`), and a key that the program does not write (`steps[key]` on a `JSON` input) ends the path in `*` (`steps.*`), so a host never misses a read. A path in an argument to a function, or in a function of the program, counts for the program.

### 8.8 Stored functions

A **stored function** is a function the host keeps outside the program, for example a function that a person saved once in an application (flows plan WFC.1). The host gives the list when it creates the runtime (`createMinab({ storedFunctions })`, and the same option on the browser runtime `createWorkerMinab`). Each one has a name, typed parameters, a return type, a version and its **source**: the body, written exactly like the body of a `fn` between `{` and `}` (§8.2): `let` lines and other statements, then the result expression. There is no `return`.

```ts
createMinab({
    schema,
    storedFunctions: [
        {
            name: 'vatOf',
            params: [{ name: 'amount', type: 'DECIMAL' }, { name: 'rate', type: 'INTEGER' }],
            returns: 'DECIMAL',
            source: 'ROUND(amount * rate / 100, 0)',
            version: 3
        }
    ]
});
```

A program calls a stored function by its name, with no new syntax. It behaves exactly like a `fn` declared at the top of the program: the same typing (arity, argument types, no implicit conversion, `INTEGER` and `DECIMAL` mix), the same evaluation, and the same rule for SQL inside a query (§8.4):

```
.total == .net + vatOf(.net, 9)
```

```
FROM Invoice
WHERE vatOf(.net, 9) > 1000000
SELECT .id
```

The first one is a form rule. It reads only the record and calls a pure function, so its tier is `local` and it runs in the browser. In the second one the body is copied into the SQL: the `WHERE` holds `round(…)` of `"Invoice"."net"` times the rate, with the literals as parameters. It is one statement, with no call for each row.

**Rules of a stored function.** The runtime checks the list once (on the first `prepare` or `libraryDiagnostics` call) and keeps only the functions with no error. A call to a function that was left out is `call.unknownFunction`. `minab.libraryDiagnostics()` gives every problem with the function's name and a range inside its source (line 0 is the first line of the source).

- **Names.** A name follows the rule of a `fn` (§5.3): it needs a lowercase letter and may not be a table. A name used twice in the list, the name of a host function or a host input, or a program `fn` with the name of a stored function is `function.nameTaken` (`params.by` says what has the name). A `let` or a parameter may not reuse it (`scope.nameIsFunction`).
- **Types.** Parameter and return types are scalar type words (`TEXT`, `DECIMAL?`, `INTEGER[]`, …). The body's result must have the return type (`type.functionReturnMismatch`). A wrong type word or parameter name is the host developer's mistake: `createMinab` throws a `HostDeclarationError`.
- **Pure.** The body reads no table (`#T`, `FROM`, a subquery), no record (`.`, `^`, `$`, `KEY`), no host input, no special user or group (`@name`, `@@name`), no clock (`NOW()`, `TODAY()`), calls no host function and writes nothing. Each one is `function.notPure`, and `params.what` says which: `table`, `record`, `hostInput`, `specialUser`, `clock`, `hostFunction` or `write`. A `.` inside a `[...]` filter of the body is that filter's element, so it is fine. Assigning a local `let` is fine.
- **No cycle.** A stored function may call other stored functions, but never in a cycle: `function.recursive`, with the chain in `params.chain` (`a → b → c → a`). A function that calls into a cycle is left out with the cycle. Each call counts toward the call depth limit.
- **Inside a query** a stored function is copied into the SQL only when its body is one expression with no statements (the rule of §8.4); otherwise `query.functionNotInlinable`. An `if` or `switch` expression becomes `CASE`. Outside a query the interpreter runs any stored function.
- **Errors at run time.** An error inside a stored function names it in `params.function`, and its range is inside the function's source. The innermost stored function wins.

**What a host learns.** `analysis.storedFunctions` lists the stored functions a program calls, directly and through other stored functions, each once, with the host's version: `[{ name: 'vatOf', version: 3 }]`. A call adds only what its arguments read, so `dependsOn(field)` and the tier see through it.

**A condition as SQL for the host.** `prepared.compileRowSql({ table, alias, paramOffset?, clock? })` turns a boolean program over the record into **one SQL boolean** for the host's own `WHERE` (Shamsine puts a grid filter with a function call into its query this way). `.field` is `"alias"."sqlName"`, every value is a parameter (the first one is `$(paramOffset + 1)`), stored functions are copied in, and `NOW()` / `TODAY()` become parameters from the given clock. It answers `{ ok: true, text, params }`, or `{ ok: false, refused, error }`: `compile.notRowSql` for a program that reads a link or a table, calls a host function, reads a host input, reads users or groups, reads the whole record or `$`, has statements, or is not `BOOLEAN`; the compiler's own code (for example `query.functionNotInlinable`) for a part with no SQL form.

---

## 9. Flow Control

`if` and `switch` (§9.1, §9.2) are **expressions** — every branch evaluates to a value, and both are usable anywhere any other expression is (a `let` initializer, a tail, an argument). Both accept a **block** as a branch's body — `let`s, assignments, loops, then a tail expression — so a branch can run several statements before producing its value. Assignment and loops (§9.3, §9.4) are the opposite: **statements**, not expressions — they produce no value and can't themselves be a `let` initializer, a tail, or an `if`/`switch` branch's *result* (though they can appear inside a branch's block, ahead of that result).

### 9.1 `if` / `else`

```
'if' Expression Block ('else' (Block | IfExpr))?
```

`else` is **optional**. When it's present, both branches are ordinary blocks and their tail types must agree, exactly as before. When it's **omitted**, the missing branch is treated as implicitly producing `null` — so the whole `if` expression's type is the `then`-branch's type, made **nullable** (§7.2). This is why nullable types exist: without them, an else-less `if` would have no sound way to describe what happens on the false path; with them, `null` is simply the honest, typed answer.

```
let tier: TEXT? = if .total > 1000 { "gold" };
```

`tier` is `TEXT?` here, not `TEXT` — the assignment above is only valid because the declared type is nullable. Writing `let tier: TEXT = if .total > 1000 { "gold" };` (no `?`) parses fine but is a **semantic** error: the `if`'s inferred type is `TEXT?`, and `TEXT?` can't satisfy a non-nullable `TEXT` — same category of check as any other type mismatch (§12 item 8), just triggered by the implicit `null` rather than a written one.

`else if` chains via recursion, same as before, and can itself omit its own final `else`:

```
let tier: TEXT = if .total > 1000 { "gold" } else if .total > 100 { "silver" } else { "bronze" };
```

Each branch is still a full **block** (§9.2/§8.2's `Block`: `let`s, assignments, loops, then a tail expression) — not just a single bare expression — so a branch can run statements before settling on its result. Because a branch is a full block, it can hold assignments and function calls ahead of its tail — this is what lets you write "if true, update this, then call that function." Note that a function call's result needs to be captured (even into a `let` you don't otherwise use) rather than left bare — there's no free-standing "call statement" that discards a result, only the same statement forms available everywhere else (`let`, assignment, loops, `break`/`continue`, `INSERT`/`UPDATE`/`DELETE`), matching the tail-position restriction from §6.3 (a bare expression is never allowed to sit mid-block, only in the one designated tail slot):

```
if .total > 1000 {
    total = total + 100;
    let notified: BOOLEAN = notifyManager(.customer_id);
    "flagged"
} else {
    "ok"
}
```

If a branch's only purpose is its side effects and it has no value worth naming, dropping `else` (rather than writing a matching trivial `null` branch by hand, the way earlier examples in this doc did before nullable types existed) is now the more direct way to say that:

```
if shouldProcess {
    result = processOrder(orderId);
    null
}
```

The branch still needs *some* tail (`null`, here) — a block with no tail at all has an undefined type in a value-producing position, the same open question a tail-less function body already has (§8.2) — but the `else` branch itself no longer needs to be spelled out; omitting it produces the same nullable-`null` result implicitly. If the branch genuinely has no value worth naming at all, `if!` (§9.1.1) is the more direct tool — no `null` tail, no nullable-type dance, just a statement.

Same `{` ambiguity rule as `switch` applies here: `{` after the condition always starts a `Block`, never a bare `JsonObjectLiteral` — wrap a literal object result in parens (`({ ... })`) if that's what a branch should produce.

### 9.1.1 `if!` — `if` as a statement

Everything in §9.1 is `IfExpr`, an **expression** — it can only appear where an expression is legal (a `let` initializer, an assignment's value, an argument, or the one designated tail slot per block, §6.3). Even an else-less, side-effect-only `if` is still bound by that: it can only be **the last thing in its enclosing block**, and every branch it does write still needs its own tail value (even a trivial `null`), because it's still, fundamentally, a value-producing construct.

`if!` is a genuinely separate production — `IfStatement`, not an expression at all. It has no value, no type to satisfy, and no tail requirement on its branches, and it's a `BodyStatement` (§11): usable anywhere a statement is valid, including in the middle of a block, with ordinary code after it.

```
'if!' Expression Block ('else' (Block | IfStatementElse))?
```

```
if! v % 2 != 0 {
    continue;
}

seen = seen + 1;

if! v > threshold {
    result = v;
    break;
}
```

Both `if!`s above are ordinary statements sitting in a normal statement sequence — the second one isn't a block's tail, and neither branch needs a trailing value. `else`/`else if` still work exactly as you'd expect, and are just as optional as they are for `IfExpr` — but there's no nullable-type story here at all, because there's no value in the first place:

```
if! newStatus == "severe" {
    INSERT #CollectionsQueue
    VALUES { customer_id: customer.id, reason: newStatus };
}
```

**Why the `!` specifically.** A block's grammar (`'{' (statements+=BodyStatement)* (tail=MainStatement)? '}'`) has to decide, on seeing an `if`-shaped token right before the closing `}`, whether it's "one more `BodyStatement`" or "the tail." If both productions shared the identical `'if' Expression Block ('else' ...)?` shape and only the keyword told them apart, that decision would still be safe — the danger would only appear if the *same* leading keyword could mean either one, forcing the parser to scan arbitrarily far ahead to see which. Giving the statement form its own distinct leading token (`if!` — one atomic keyword, not `if` followed by a separate `!`) means the lexer resolves this before the parser ever has to guess, via the same longest-match-wins mechanism already relied on for `isnot` vs. `is` and `+:` vs. `+` — `if!` and `if` are simply two different tokens, full stop. `else if` chains inside an `if!` reuse plain `if` (`IfStatementElse`, not `IfExpr`) — safe because that position is only ever reached *after* already committing to `IfStatement` via its `else`, so there's nothing left to disambiguate there.

### 9.2 `switch`

```
'switch' Expression '{'
    (Value (',' Value)* '=>' Result ',')*
    '_' '=>' Result
'}'
```

- Case values are **literals only** (string, number, boolean, null) — this is plain value-equality matching, not pattern matching over structured data or enum variants (deferred, per the earlier decision not to add enums yet).
- A case may list several values sharing one result: `"pending", "shipped" => ...`.
- The trailing `_ =>` default arm is **mandatory and grammar-enforced** — a `switch` without one simply doesn't parse. (`if` no longer has an equivalent requirement — its `else` is optional, §9.1 — since `switch` is exhaustive-by-construction over its listed cases while `if` only ever has one condition to check.)

```
let priority: INTEGER = switch .status {
    "urgent" => 1,
    "high" => 2,
    "normal", "low" => 3,
    _ => 0
};
```

**A `switch` arm's result can also be a block** — `{ let ...; tail }` — using the same statement forms as a function body (§8.2), with its own tail expression as the arm's result:

```
fn classifyOrder(orderId: UUID): TEXT {
    let status: TEXT = (
        FROM Order WHERE .id == orderId SELECT .status
    );

    switch status {
        "cancelled" => "closed",
        "shipped", "delivered" => {
            let hasShipment: BOOLEAN = EXISTS(#Shipment[.order_id == orderId]);
            if hasShipment { "fulfilled" } else { "pending shipment" }
        },
        _ => "open"
    }
}
```

Block and plain-expression arms mix freely in the same `switch`, as shown above.

**`{` is always read as a block, never as a bare `JsonObjectLiteral`, in a switch-arm result position.** This mirrors Rust's own block-vs-struct-literal rule, and exists for the same reason: `JsonObjectLiteral` (§7.3) also starts with `{`, and telling the two apart from the opening token alone isn't possible. If an arm's result is meant to be a JSON object literal, wrap it in parens to force it back into plain-expression territory:

```
switch .tier {
    "gold"   => ({ discount: 20, freeShipping: true }),
    "silver" => ({ discount: 10, freeShipping: false }),
    _        => ({ discount: 0, freeShipping: false })
}
```

Without the parens, `{ discount: 20, freeShipping: true }` is read as the start of a `Block`: `discount` parses as a bare `NameRef` expression attempting to be the block's tail, and then the parser hits `:` where it expects the closing `}` — a parse error, not a silent misinterpretation, but a confusing one (it won't say "wrap this in parens for a JSON object"), so it's still worth knowing about ahead of time rather than discovering it here.

### 9.3 Assignment

`let` bindings are **mutable by default** — Minab has no constants (for now; see §12 item 13). A target can be reassigned with plain `=`, no type annotation and no `let`:

```
Target ('=' | '+=' | '-=' | '*=' | '/=' | '?=' | '|=') Expression ';'
```

```
let total: INTEGER = 0;
total = total + 5;
```

**The target is a full expression, not just a bare name.** A separately-declared `let` name still works exactly as above, but a `.`-rooted field-access path is equally valid — walking through a record's relations to reach a nested field:

```
.doctor.id = 21;
```

Not every expression is a legal target, only a bare name or a chain of `.field`/`[...]` steps rooted in one — an arithmetic expression or a literal on the left of `=` is a semantic error, since there's nothing there to assign into. Whether the target is even declared, and whether the value's type matches, are semantic checks too, same category as everywhere else in this doc.

**Auto-creating a missing link in the path with `!`.** If a step in the path is a `ref` and it's currently `null`, the assignment beyond that point is a **no-op** by default — consistent with `.field` traversal already propagating `null` when reading (§7.7), now extended to writes. Appending `!` right after that specific step instead means "create the missing record first, then continue" — so a `null`-safe path and an auto-creating one can be mixed freely, step by step:

```
.doctor.id = 21;              // no-op if .doctor is null
.doctor!.id = 21;              // creates .doctor first if it's null, then sets its id
.a!.b.c!.d.e! = { name: 'x' };  // vivify at a, c, and e; b and d propagate null if they're missing
```

If a step marked `!` genuinely can't be created (some other required field has no value, no default, whatever the real schema demands) — that's a **runtime error**. Nothing about this is visible to the grammar or even the type-checker; it depends on constraints only the real schema knows about. `!` on a `collection` step is meaningless, since a `collection` is never itself `null` (§7.7). It is a check error, `type.vivifyOnCollection`, not silently ignored (§12 item 17).

**Filtering which elements a path assignment touches.** When a step in the path is a `collection`, an inline `[filter]` narrows which elements the rest of the path (and the final assignment) applies to — the same `[...]` already used for reading (§3.2), now also usable mid-path in a write:

```
.doctor.patients[.city == 'istanbul'].activate = true;
// same effect as:
UPDATE .doctor.patients
WHERE .city == 'istanbul'
SET { activate: true };
```

The `[filter]` is optional — `.doctor.patients.activate = true;` (no filter at all) sets `.activate` across *every* patient, the unfiltered case of the same mechanism.

**`|=` — merge, rather than replace.** Plain `=` replaces a field's value outright. `|=` instead merges an object literal's fields into the target — meaningful for a `ref` (merge fields into the related record) or a `JSON` value (merge keys into the existing object), and it implies "create it first if missing" on its own, which is exactly why a `!` right before `|=` never adds anything — there's nothing left for it to do. On a `collection` target, `|=` merges those fields into every matching element, the multi-field counterpart to `=`'s single-field bulk-set:

```
.doctor |= { name: 'Dr. Smith' };                          // merge into .doctor, creating it if null
.doctor.patients[.city == 'istanbul'] |= { checked: true };  // merge into every matching patient
```

**A spacing hazard worth knowing about — two of them now.** A nullable type's trailing `?` (§7.2) can end up directly adjacent to a following `=` — write `let x: INTEGER? = 5;` with a space, not `let x: INTEGER?=5;`, or the lexer's longest-match rule greedily consumes `?=` as one token where a plain initializer needs a bare `=`. The vivify marker has the same hazard with plain `=` specifically: `.doctor! = 21;` (space) is "vivify, then assign"; `.doctor!=21;` (no space) lexes as the existing `!=` (not-equal) comparison operator instead, which isn't even valid there since a comparison can't be an assignment target. This doesn't happen with `!` before any of the *other* operators (`+=`, `|=`, etc.) — only a bare `=` shares a first character with an already-existing token (`!=`) that `!` could accidentally complete. Both hazards are spacing conventions to follow, not ambiguities the parser has to resolve alone — every example in this document already puts a space around every assignment operator.

**Compound assignment.** `+=`/`-=`/`*=`/`/=` update the target relative to its current value, same shape as the `SET`-clause operators (§10.3) but spelled with `=` instead of `:`, matching ordinary assignment's own `=`. `+=` means numeric increment or string concatenation depending on the target's declared type (one operator, disambiguated by type, same rule as `SET`'s `+:`); `-=`/`*=`/`/=` are numeric only.

```
let total: INTEGER = 0;
total += 5;    // total = total + 5

let label: TEXT = "order";
label += "-42";    // label = "order-42"
```

**`?=` — assign only if currently `null`.** The target must be a nullable type (§7.2); `x ?= expr` leaves `x` unchanged if it's already non-`null`, and sets it to `expr` only if it's currently `null` — a null-coalescing assignment.

```
let discount: DECIMAL? = null;
discount ?= 0.10;    // discount was null, so it's now 0.10

discount ?= 0.20;    // discount is already 0.10 (not null), so this is a no-op
```

Using `?=` on a non-nullable target is a semantic error — same category as assigning `null` to one directly (§7.2) — since a non-nullable variable can never *be* `null` in the first place, so "assign only if null" could never trigger.

Unlike everything else introduced so far, `AssignmentStatement` is **not an expression** — it produces no value, so it can't be a `let` initializer, a tail, or an `if`/`switch` branch's result. It's a `BodyStatement`: valid wherever a `let` is valid (the top level, or inside a function/loop body), never anywhere an `Expression` is expected.

A parsing note worth being upfront about: since the target is now a full expression rather than a single token, `AssignmentStatement` and a block's own tail (§6.3) share the same possible leading tokens (a bare name, or `.`). They're still distinguishable — `Postfix` (§11) parses a `.field`/`[...]` chain deterministically, greedily, with no guessing involved in how far to extend it; only *after* that self-terminating process stops does the parser check whether an assignment operator follows (this statement) or something else does (the tail, or a different statement). That's a different shape from the original tail-ambiguity bug (§6.3), where the two alternatives were identical with nothing but an *optional*, arbitrarily-later token to tell them apart. Flagged rather than just assumed — this specific interaction hasn't been run through an actual parser, and is worth verifying there before leaning on it further.

### 9.4 Loops

All three loop forms share one grammar rule and one body shape, and — like `AssignmentStatement` — **loops are statements, not expressions.** A loop's body tail, if it has one, is simply discarded; the loop itself never produces a value:

```
(Label ':')? 'loop'
    ( Variable 'from' Expression 'to' Expression (('by' Expression) | ('where' Expression))?
    | Variable 'in' Expression ('where' Expression)?
    | Expression
    )
'{' statement* MainStatement? '}'
```

**Range loop**, with an optional `by` (step) or `where` (filter) — mutually exclusive, not combinable:

```
let sumEven: INTEGER = 0;

loop n from 0 to 20 by 2 {
    sumEven = sumEven + n;
}

sumEven
```

```
let sumOdd: INTEGER = 0;

loop n from 1 to 20 where n % 2 != 0 {
    sumOdd = sumOdd + n;
}

sumOdd
```

**For-in loop**, over anything array- or collection-typed — including a relational `collection(Table)` field. This is another valid way to consume a collection-valued expression, alongside the aggregate/predicate reductions from §3.4. Entering the loop body pushes the collection's element as the new `.` (§2.2) — exactly like `[...]` filtering already does — and the loop's named variable is just an alias for that same element. `.field` and `order.field` are fully interchangeable, in any combination, including within the same expression — same relationship bare `.field` has to `alias.field` in a `FROM` (§4.2):

```
let shippedTotal: DECIMAL = 0;

loop order in .orders where .status == "shipped" AND order.total > 0 {
    shippedTotal = shippedTotal + order.total;
}

shippedTotal > 500
```

`.status` and `order.total` in the same `WHERE`-guard expression above resolve to the same record — there's no rule requiring one style over the other, or forbidding mixing them; `order` is simply a name for whatever `.` already refers to inside the loop.

`^` still reaches back to whatever `.` was *before* the loop pushed this new scope — the same rule `[...]` filtering already follows (§3.2) — and the named variable (`order`) is the more convenient tool once you're nested inside something that's re-pushed `.` to mean something else (a further `[...]` filter, or another loop), the same way `#alias` is the arbitrary-depth counterpart to `^`.

**Bare-condition loop** (`while`-style) — just `loop <Expression> { }`, with no `from`/`in`:

```
fn countUntilOver(limit: INTEGER): INTEGER {
    let count: INTEGER = 0;
    let runningTotal: INTEGER = 0;

    loop runningTotal <= limit {
        count = count + 1;
        runningTotal = runningTotal + count;
    }

    count
}
```

Distinguishing this from the range/for-in forms only needs 2-token lookahead — after `loop` and an identifier, either `from`/`in` follows or it doesn't, and neither keyword is a valid way to continue an ordinary expression, so there's no case where the parser has to guess. Same bounded-lookahead shape as the `TupleAccess`/`FilterAccess` split (§7.6), not the unbounded-scan problem that broke the earlier tail-expression design (§6.3).

**Labels, `break`, and `continue`.** A loop may be optionally labeled (`label: loop ...`); `break`/`continue` may optionally name a label to target an outer loop instead of the innermost one:

```
fn firstPairOver(a: INTEGER[], b: INTEGER[], limit: INTEGER): INTEGER {
    let result: INTEGER = 0;

    outer: loop x in a {
        inner: loop y in b {
            if x + y > limit {
                result = x + y;
                break outer;
                null
            } else {
                continue inner;
                null
            }
        }
    }

    result
}
```

`break`/`continue` are statements, not expressions, same as assignment and loops themselves. What the grammar doesn't check: that a named label in `break`/`continue` actually refers to an enclosing loop (as opposed to a typo, or a label that exists but doesn't enclose this point), or that a bare (unlabeled) `break`/`continue` even appears inside *some* loop at all — both are semantic checks.

Note that `outer`/`inner` here each still push a `.` per the rule above, even though the example never uses it — `x` and `y` are plain `INTEGER`s (not records), so there's no field to reach via `.`, and naming both loop variables is what actually matters for telling them apart once nested. The named-variable form and `.` aren't in tension; the example just has no reason to reach for `.` when the values are scalars and already have clear names.

### 9.5 Call statement

A call followed by `;` is a statement: `LOG(x);`. It runs the call and drops the value. It is a `BodyStatement`, so it is valid wherever a `let` is valid: the top level, a function body, a loop body or a block.

```
fn discounted(total: DECIMAL, rate: DECIMAL): DECIMAL {
    let cut: DECIMAL = LOG(total * rate / 100, "cut");
    LOG(cut);
    total - cut
}
```

Only a call may stand alone. A statement such as `1 + 2;` is the error `call.statementNotACall`. The grammar rule `AssignmentOrCall` reads the leading expression once. An assignment operator after it makes an `AssignmentStatement`, and `;` makes a `CallStatement`. The grammar takes any expression there, and the checker narrows it to a call. (A separate rule that also began with an expression made parsing about 50% slower.) A call without `;` at the end of a block is still the block's tail. A call statement may call a user function or a host function; the value is dropped (a host function's effect is the reason to call it).

---

## 10. Data Manipulation (`INSERT` / `UPDATE` / `DELETE`)

Like assignment and loops (§9.3, §9.4), these are **statements, not expressions** — they produce no value. They're `BodyStatement`s (§11), so they're usable at the top level, inside a function body, or inside a loop body — anywhere `let`, an assignment, or a loop already is. Because a whole Minab document can already execute under a record context (this is exactly how a top-level `VALIDATE`-style rule works today, §6 — `.` there means "the record being validated"), the same is true here: a `DELETE`/`UPDATE`/`INSERT` written at the top level of a document invoked against a specific record can use `.` for that record and `^` to escape a nested filter back to it, with no new scoping mechanism needed beyond what §2.2/§3.2 already define.

All three share one target-resolution rule: the target expression must resolve (a semantic check, not a parse-time one) to something you can actually mutate — a relational `collection(Table)` field, a `JSON`-array field, or a whole table via `#Table` — not an arbitrary scalar.

### 10.1 `INSERT`

```
'INSERT' target=Expression 'VALUES' payload=(Query | Expression)
```

```
INSERT .customers
VALUES {name: 'hamed', surename: 'zakeri'};

INSERT .customers
VALUES #Customers;

INSERT .customers
VALUES #Customers[.city == 'Istanbul'];

INSERT .customers
VALUES FROM #Customers WHERE .city == 'Istanbul' SELECT .;
```

`VALUES`'s payload is either a single row (a `JsonObjectLiteral` — already an ordinary `Expression`, nothing new needed there) or a source of many rows: `#Table`, a filtered `#Table[...]`, or a full pipeline `Query`. The `Query` case is why the payload's grammar is `Query | Expression` rather than just `Expression` — a bare (unparenthesized) `Query` isn't itself a valid `Expression` (§5.4 requires parens for that), but this is exactly the same shape as `MainStatement` (§6.3): a `Query | Expression` alternation used in exactly **one** fixed, non-repeated grammar slot. That's the specific pattern that's safe — the danger from §6.3's original bug was a bare `Expression` appearing ambiguously *inside a repeated list*, not in a single designated slot like this one.

An object literal's keys are checked against the target table's actual declared columns — a schema-directed check, different from `JSON`'s free-form key acceptance (§7.3) even though the literal syntax is identical.

### 10.2 `DELETE`

```
'DELETE' target=Expression (whereClause=WhereClause)? (orderByClause=OrderByClause)? (limitClause=LimitClause)?
```

```
DELETE .customers[2];
DELETE .customers[.city == 'Istanbul'];
DELETE #customers[.city == 'Istanbul'];
DELETE .customers WHERE .city == 'Istanbul';
DELETE .customers[.city == 'Istanbul' AND ^.marked == true];
DELETE .customers[.city == 'Istanbul' OR ^.ignored == true];
DELETE .customers WHERE .orders_total < 1000 ORDERBY .orders_total DESC LIMIT 10;
```

An inline `[...]` filter on the target and a separate `WHERE` clause are two ways to say the same thing — `DELETE .customers[.city == 'Istanbul']` and `DELETE .customers WHERE .city == 'Istanbul'` are equivalent, since `target` is a general `Expression` (which may already carry its own postfix filter) and `WhereClause` is just an additional, independent filter on top of whatever `target` evaluates to. `ORDERBY`/`LIMIT` reuse the exact clauses `Query` already has (§11) — there's no separate `TOP(n)` syntax; `LIMIT n` is the one way to say "at most N rows," here and in `Query`.

`.customers[2]` and integer indices generally follow §3.5's rule exactly: legal when `.customers` is a `JSON` array, a semantic error when it's a relational collection.

### 10.3 `UPDATE`

```
'UPDATE' target=Expression (whereClause=WhereClause)? (orderByClause=OrderByClause)? (limitClause=LimitClause)?
'SET' '{' (assignments+=SetAssignment (',' assignments+=SetAssignment)*)? '}'

SetAssignment: key ('+:' | '-:' | '*:' | '/:' | ':|' | ':') value
```

```
UPDATE .customers
SET { city: 'Istanbul' };

UPDATE .customers[.city == 'Istanbul']
SET { checked: true };

UPDATE .customers[.city == 'Istanbul']
SET { someStringField: null };

UPDATE .customers
WHERE .city == 'Istanbul'
SET { puan +: 10, hardness /: 2, multiplier *: 2, reducer -: 10 };

UPDATE .customers
WHERE .city == 'Istanbul'
SET { address +: ' KARTAL/Istanbul' };

UPDATE .customers
WHERE .$index > 2
SET { address +: ' KARTAL/Istanbul' };
```

`SET`'s clause order matches every example above: target, then optional `WHERE`/`ORDERBY`/`LIMIT`, then `SET` last — deliberately not SQL's `UPDATE ... SET ... WHERE` ordering, since every one of your own examples put `SET` at the end.

A plain `key: value` pair replaces the field outright. The four compound forms mutate it relative to its current value: `+:` (numeric increment, or string concatenation when the field is text-typed — one operator, disambiguated by the field's declared type, same category of semantic check as everywhere else in this doc), `-:`/`*:`/`/:` (numeric only). `:|` merges an object literal's fields into a `ref`- or `JSON`-typed field, rather than replacing it wholesale — the `SET`-clause counterpart to ordinary assignment's `|=` (§9.3), spelled with `:` to match every other `SET` operator's colon-first shape:

```
UPDATE .customers[.city == 'Istanbul']
SET { metadata :| { verified: true } };
```

One judgment call here worth flagging: the colon-style compound operators are what's implemented — `address +: '...'` — rather than a separate `+=` spelling for the string case, since having two different compound-operator spellings side by side in the same `SET {...}` block (colon-style for most of them, equals-style for one) seemed like an inconsistency rather than an intentional distinction. Say so if string append was actually meant to look different from numeric increment. (Ordinary variable assignment does have its own `+=`/`-=`/`*=`/`/=`/`|=` now, §9.3 — the two families don't overlap: `SET`'s colon-style is only ever for object-literal fields inside `UPDATE`, equals-style is only ever for a plain assignment statement's target.)

`+:`/`-:`/`*:`/`/:`/`:|` are new two-character tokens, distinct from the existing single-character `+`/`-`/`*`/`/`/`:` — same precedented pattern as `==` vs `=` or `isnot` vs `is`, where a longer literal token takes priority over its shorter prefix.

### 10.4 How writes run

This note says how a host runs the statements above (decision D26). It adds no syntax.

- **Targets.** `INSERT`, `UPDATE` and `DELETE` write to a table (`#Customer`) or to a to-many relation of a record (`.orders`), with an optional filter. A relation target adds the link to its owner: `UPDATE .orders …` only touches the orders of that record, and `INSERT .orders …` sets the foreign key.
- **`JSON` arrays.** A `JSON` column that holds an array (`.tags`, `.doctor.tags`) is also a target. It is one value, so the host reads it, changes it in memory and writes the whole new value back with one `UPDATE` of that column (ADR 0001). `INSERT … VALUES x` adds `x` at the end; a list adds each element (wrap it in a list to add a list as one element); a `null` column starts an empty array. `UPDATE` and `DELETE` choose elements with `[n]`, `[filter]`, `WHERE` (also `.$index`), `ORDERBY` and `LIMIT`, and an `UPDATE` needs elements that are objects. If nothing is chosen, nothing is written. In a dry run the run keeps the value it would have written, so a second write to the same column starts from the first.
- **Path assignment.** `.doctor.id = 21;` becomes one `UPDATE` of the rows the path ends at (§9.3). A step that is `null` ends the assignment with no effect. A `!` step first asks if the link is empty; if so, it creates a row with default values and links it, in the same transaction. If the table needs a value that has no default, the run fails with `eval.cannotCreateRecord` and everything is rolled back. `|=` on a relation merges the fields of the object into the related row (creating it when missing), and a filtered to-many step is one `UPDATE … WHERE`. A path may start at `.`, `^` or a loop variable over a table. A relation step after a to-many step is not supported (`compile.writePath`). In a dry run, a created row is assumed to exist: the steps after it are listed only while they have a `!`, because a new row has no links yet.
- **One statement each.** Each write becomes one parameterized SQL statement. Every value is a bound parameter. `ORDERBY` and `LIMIT` on `UPDATE` and `DELETE` choose the rows through a key subquery.
- **One run is one transaction.** All writes of a run, and the reads after them, share one transaction. If any step fails, all writes of the run are rolled back. A host may give a transaction it already started. Then the host commits or rolls back.
- **Dry run.** A host chooses how a run writes: `dry-run` collects the statements and runs none of them (reads still run), or `apply` runs them. There is no default for a host. The `minab` command is a dry run unless you give `--apply`.
- **Rules cannot write.** A record rule or a field rule (§6) may not contain `INSERT`, `UPDATE`, `DELETE` or an assignment to a record path. The checker reports `rule.writeInRule`. Writing is for a program that a host runs on purpose, for example a command.

---

## 11. Grammar Reference (Langium)

The full grammar targeting the Langium playground:

```langium
grammar Minab

entry Model:
    (declarations+=Declaration)*
    (tail=MainStatement)?;

Declaration:
    BodyStatement | FunctionDecl;

MainStatement:
    Query | Expression;

Query:
    'FROM' source=FromSource ('AS' alias=Name)?
    joins+=JoinClause*
    (whereClause=WhereClause)?
    (groupByClause=GroupByClause)?
    (havingClause=HavingClause)?
    (selectClause=SelectClause)?
    (orderByClause=OrderByClause)?
    (limitClause=LimitClause)?;

FromSource infers Expression:
    TableRef | NamedScope | CurrentRecord ({infer FilterAccess.receiver=current} '[' filter=Expression ']')?;

TableRef infers Expression:
    {infer TableRef} name=QualifiedName;

JoinClause:
    (left?='LEFTJOIN' | cross?='CROSSJOIN' | 'JOIN') source=QualifiedName 'AS' alias=Name
    ('ON' condition=Expression)?;

WhereClause:
    'WHERE' condition=Expression;

GroupByClause:
    'GROUPBY' keys+=GroupKey (',' keys+=GroupKey)*;

GroupKey:
    expression=Expression ('AS' alias=Name)?;

HavingClause:
    'HAVING' condition=Expression;

SelectClause:
    'SELECT' distinct?='DISTINCT'? (all?='*' | items+=SelectItem (',' items+=SelectItem)*);

SelectItem:
    expression=Expression ('AS' alias=Name)?;

OrderByClause:
    'ORDERBY' items+=OrderItem (',' items+=OrderItem)*;

OrderItem:
    expression=Expression direction=('ASC' | 'DESC')?;

LimitClause:
    'LIMIT' limit=NUMBER ('OFFSET' offset=NUMBER)?;

VariableDecl:
    'let' name=Name ':' type=Type ('=' value=Expression)? ';';

Type:
    TypeRef | TupleType;

TupleType:
    '(' elementTypes+=Type (',' elementTypes+=Type)+ ')';

TypeRef:
    base=(
        'TEXT' | 'CITEXT' | 'INTEGER' | 'DECIMAL' | 'BOOLEAN' |
        'DATE' | 'TIME' | 'DATETIME' | 'UUID' | 'JSON' | 'USER' | 'USERGROUP'
    )
    nullable?='?'?
    (array?='[]' arrayNullable?='?'?)?;

FunctionDecl:
    'fn' name=Name '(' (params+=Param (',' params+=Param)*)? ')' ':' returnType=Type
    '{' (body+=BodyStatement)* (tail=MainStatement)? '}';

Param:
    name=Name ':' type=Type;

BodyStatement:
    VariableDecl | AssignmentOrCall | LoopStatement | BreakStatement | ContinueStatement
    | InsertStatement | DeleteStatement | UpdateStatement | IfStatement;

InsertStatement:
    'INSERT' target=Expression 'VALUES' payload=ValuesPayload ';';

ValuesPayload:
    Query | Expression;

DeleteStatement:
    'DELETE' target=Expression
    (whereClause=WhereClause)?
    (orderByClause=OrderByClause)?
    (limitClause=LimitClause)? ';';

UpdateStatement:
    'UPDATE' target=Expression
    (whereClause=WhereClause)?
    (orderByClause=OrderByClause)?
    (limitClause=LimitClause)?
    setClause=SetClause ';';

SetClause:
    'SET' '{' (assignments+=SetAssignment (',' assignments+=SetAssignment)*)? '}';

SetAssignment:
    key=(Name | STRING) operator=('+:' | '-:' | '*:' | '/:' | ':|' | ':') value=Expression;

// One rule for both, so the parser reads the leading expression once: after it, `=`
// (or another operator) makes an assignment and `;` makes a call statement.
// The checker requires that a call statement is a call (`call.statementNotACall`).
AssignmentOrCall infers BodyStatement:
    Expression (
        {infer AssignmentStatement.target=current} operator=('=' | '+=' | '-=' | '*=' | '/=' | '?=' | '|=') value=Expression
        | {infer CallStatement.call=current}
    ) ';';

LoopStatement:
    (label=Name ':')?
    'loop'
    ( (variable=Name 'from' lowerBound=Expression 'to' upperBound=Expression
        (stepClause=StepClause | whereClause=WhereGuard)?)
    | (variable=Name 'in' iterable=Expression (whereClause=WhereGuard)?)
    | condition=Expression
    )
    '{' (statements+=BodyStatement)* (tail=MainStatement)? '}';

StepClause:
    'by' step=Expression;

WhereGuard:
    'where' condition=Expression;

BreakStatement:
    'break' (label=Name)? ';';

ContinueStatement:
    'continue' (label=Name)? ';';

// A name as the user writes it: a plain name (ID) or a backtick name
// (QUOTED_NAME). Everything user-facing uses this rule. The value converter
// (`minab-value-converter.ts`) removes the backticks and the escapes.
// `USER` and `USERGROUP` are type words, but a 1.0 program may use them as a name
// (a column, a `let`, a table), so a name accepts them too (the 1.x promise).
Name returns string:
    ID | QUOTED_NAME | 'USER' | 'USERGROUP';

QualifiedName returns string:
    Name ('.' Name)*;

Expression:
    Or;

Or infers Expression:
    And ({infer BinaryExpression.left=current} operator='OR' right=And)*;

And infers Expression:
    Not ({infer BinaryExpression.left=current} operator='AND' right=Not)*;

Not infers Expression:
    {infer UnaryExpression} negated?='NOT' operand=Not
    | Comparison;

Comparison infers Expression:
    Additive (
        {infer BinaryExpression.left=current}
            operator=('==' | '!=' | '<=' | '>=' | '<' | '>' | 'IN' | 'LIKE')
            right=Additive
      | {infer TypeTestExpression.value=current}
            operator=('is' | 'isnot')
            test=JsonKind
    )?;

Additive infers Expression:
    Multiplicative ({infer BinaryExpression.left=current} operator=('+' | '-' | '|') right=Multiplicative)*;

Multiplicative infers Expression:
    Unary ({infer BinaryExpression.left=current} operator=('*' | '/' | '%' | INTEGER_DIVISION | '&') right=Unary)*;

Unary infers Expression:
    {infer UnaryExpression} operator=('-' | '+' | '!') operand=Unary
    | Postfix;

Postfix infers Expression:
    Primary (
        {infer MemberAccess.receiver=current} '.' member=Name vivify?='!'?
      | {infer TupleAccess.receiver=current} '[' index=NUMBER ']'
      | {infer FilterAccess.receiver=current} '[' filter=Expression ']'
      | {infer CallExpression.callee=current} '(' (args+=Expression (',' args+=Expression)*)? ')'
    )*;

Primary infers Expression:
    StringLiteral
    | NumberLiteral
    | BooleanLiteral
    | NullLiteral
    | CurrentRecord
    | FieldValue
    | ParentRecord
    | NamedScope
    | SpecialUserRef
    | GroupRef
    | CastExpr
    | GroupKeyRef
    | IndexRef
    | ListLiteral
    | JsonObjectLiteral
    | Subquery
    | ParenOrTuple
    | IfExpr
    | SwitchExpr
    | NameRef;

CurrentRecord infers Expression:
    {infer CurrentRecord} '.' (field=Name vivify?='!'?)?;

FieldValue infers Expression:
    {infer FieldValue} '$';

ParentRecord infers Expression:
    {infer ParentRecord} '^';

NamedScope infers Expression:
    {infer NamedScope} '#' name=Name;

SpecialUserRef infers Expression:
    {infer SpecialUserRef} '@' name=Name;

GroupRef infers Expression:
    {infer GroupRef} '@@' name=Name;

CastExpr infers Expression:
    {infer CastExpr} 'CAST' '(' value=Expression 'AS' targetType=TypeRef ')';

JsonKind:
    NullLiteral | ArrayKind | ObjectKind | StringKind | NumberKind | BooleanKind;

ArrayKind infers Expression:
    {infer ArrayKind} 'array';

ObjectKind infers Expression:
    {infer ObjectKind} 'object';

StringKind infers Expression:
    {infer StringKind} 'string';

NumberKind infers Expression:
    {infer NumberKind} 'number';

BooleanKind infers Expression:
    {infer BooleanKind} 'boolean';

GroupKeyRef infers Expression:
    {infer GroupKeyRef} 'KEY';

IndexRef infers Expression:
    {infer IndexRef} '.$index';

NameRef infers Expression:
    {infer NameRef} name=Name;

StringLiteral infers Expression:
    {infer StringLiteral} value=STRING;

NumberLiteral infers Expression:
    {infer NumberLiteral} value=NUMBER;

BooleanLiteral infers Expression:
    {infer BooleanLiteral} value=('true' | 'false');

NullLiteral infers Expression:
    {infer NullLiteral} ('null' | 'NULL');

ListLiteral infers Expression:
    {infer ListLiteral} '[' (items+=Expression (',' items+=Expression)*)? ']';

JsonObjectLiteral infers Expression:
    {infer JsonObjectLiteral} '{' (properties+=JsonProperty (',' properties+=JsonProperty)*)? '}';

JsonProperty:
    (key=Name (':' value=Expression)?) | (key=STRING ':' value=Expression);

Subquery infers Expression:
    {infer Subquery} '(' query=Query ')';

ParenOrTuple infers Expression:
    '(' Expression ({infer TupleLiteral.items+=current} (',' items+=Expression)+)? ')';

IfExpr infers Expression:
    {infer IfExpr} 'if' condition=Expression thenBranch=Block
    ('else' (elseIf=IfExpr | elseBranch=Block))?;

IfStatement:
    'if!' condition=Expression thenBranch=Block
    ('else' (elseIf=IfStatementElse | elseBranch=Block))?;

IfStatementElse:
    'if' condition=Expression thenBranch=Block
    ('else' (elseIf=IfStatementElse | elseBranch=Block))?;

SwitchExpr infers Expression:
    {infer SwitchExpr} 'switch' subject=Expression '{'
        (cases+=SwitchCase ',')*
        '_' '=>' defaultResult=SwitchResult
        ','?
    '}';

SwitchCase:
    values+=SwitchCaseValue (',' values+=SwitchCaseValue)* '=>' result=SwitchResult;

SwitchCaseValue:
    StringLiteral | NumberLiteral | BooleanLiteral | NullLiteral;

SwitchResult:
    Block | Expression;

Block infers Expression:
    {infer Block} '{' (statements+=BodyStatement)* (tail=MainStatement)? '}';

// Plain names: any Unicode letter or "_" first; then letters, digits, "_",
// and (not first) U+200C and U+200D (zero-width non-joiner and joiner, used
// inside Persian words). Written with Unicode property escapes (\p{L}, \p{N}
// and the "u" flag). Keywords stay ASCII; a longer name wins over a keyword
// ("FROMا" is a name).
terminal ID: /[\p{L}_][\p{L}\p{N}_\u200C\u200D]*/u;
// Backtick names: any text between backticks. "\`" is a backtick, "\\" a backslash.
terminal QUOTED_NAME: /`([^`\\]|\\[\s\S])*`/;
terminal NUMBER returns number: /[0-9]+(\.[0-9]+)?/;
// `\` outside a string or a backtick name is integer division. It is a terminal, not a keyword,
// because Langium writes a keyword that is a lone backslash into `ast.ts` without escaping it.
terminal INTEGER_DIVISION: /\\/;

terminal STRING: /"([^"\\]|\\.)*"|'([^'\\]|\\.)*'/;

hidden terminal WS: /\s+/;
hidden terminal SL_COMMENT: /\/\/[^\n\r]*/;
hidden terminal ML_COMMENT: /\/\*[\s\S]*?\*\//;
```

---

## 12. Open Design Questions

The language as specified in §§1–11 is stable: everything the grammar accepts has defined behavior, and the checker and evaluator implement it. Every item below is **resolved**, **retired** or **post-1.0** — there is no open question left for 1.0. A post-1.0 item is a possible extension that does not change what an existing, valid program means. Resolving one goes through the usual proposal → example → approval cycle and, when it does change the language, updates this spec and `docs/showcase.md` together.

1. ~~**`CurrentRecord` AST shape for `.field` chains.**~~ **Resolved (D24):** `.orders.total` is `CurrentRecord(field: orders)` followed by `MemberAccess(member: total)`. The evaluator, the checker and the compiler use this shape as it is. A test pins it.
2. ~~**`NOT` precedence relative to comparison.**~~ **Resolved (D24):** `NOT x == y` is `NOT (x == y)`. A test pins it.
3. ~~**`IN` / `LIKE` chaining.**~~ **Resolved (D24):** comparisons do not chain; `a < b < c` is an error. Write `a < b AND b < c`. A test pins it.
4. ~~**Visual ambiguity between `[...]` list literals and `[...]` postfix filters.**~~ **Resolved (D24):** both forms stay. How to read them: `[...]` where a **value** is expected (after `IN`, `=`, `(`, `,`, at the start of an expression) is a list; `[...]` **right after** an expression is a filter (a collection) or, with one whole number, a tuple position (§3.5). So `.status IN [1, 2, 3]` is a list and `.orders[.status == "x"]` is a filter. The grammar keeps the known Chevrotain warning for `Postfix` (a `[` after an expression can start a position or a filter); it does not change what any program means.
5. ~~**Multi-token keyword handling.**~~ Resolved: `GROUPBY`, `ORDERBY`, `LEFTJOIN`, and `CROSSJOIN` are now single compound keywords (no space), so there's no risk of `GROUP`, `BY`, `LEFT`, or `CROSS` being misparsed as identifiers elsewhere.
6. ~~**Bare `alias.field` vs. required `#alias.field` for joined scopes.**~~ Resolved: bare `alias.field` is always allowed for any active scope; `#alias` is reserved for the case where an alias's name would otherwise collide with a real field name reachable in the same expression (§4.2).
7. ~~**Depth of implicit relation traversal before requiring an explicit subquery.**~~ Resolved: `ref` chains stay fully implicit at any depth. Crossing a `collection` field produces a collection-valued expression, which cannot be used directly as a scalar/boolean — it must be reduced via an aggregate (`SUM`, `COUNT`, ...) or a predicate over an inline filter (`EXISTS`, `ALL`, `ANY`) before use (§3.4). This is a semantic rule enforced by a type-checking pass, not by the grammar itself.
8. **Variable type checking.**
   - ~~Checking mechanism~~ Resolved: **literal initializers are checked immediately**, without needing cross-reference resolution — e.g. `let x: INTEGER = "hello"` is rejected outright, since a `StringLiteral` node can never satisfy an `INTEGER`-typed `TypeRef`; this is a local, structural check on the initializer node itself. The same immediate check now also covers `NullLiteral` against a type's nullability (§7.2) — `let x: INTEGER = null` is rejected the same way, unless `x` is declared `INTEGER?`. **Non-literal initializers** — `.total`, a subquery, a function call, another variable — can't be type-checked this way, because their type depends on something the parser hasn't resolved yet (a schema field's declared type, a function's return type, another `let`'s declared type). In Langium's pipeline (parse → link → validate), that information only becomes available after **linking**, so these checks run as ordinary Langium **validation-phase** checks, not at parse time.
   - ~~**Still open:** should a second `let` for the same name be a redeclaration error, or an allowed rebinding?~~ **Resolved (D24, §7.1):** a second `let` with the same name in the same scope is the error `scope.duplicateLet`. An inner block may declare the name again (shadowing).
9. **Function scoping and recursion.**
   - ~~Recursion, closures, and body shape~~ Resolved: recursion (including mutual recursion between two functions, regardless of declaration order) is allowed. There's no `return` keyword — a function body is any number of `let`/`BodyStatement` forms followed by exactly one trailing tail `Expression`/`Query` (no `;`), the same convention used at the top level (§6.3); the grammar's rule shape (`BodyStatement*` then an optional trailing tail) already rules out anything coming after the tail. What it doesn't enforce is that the tail is actually present — it's grammatically optional even though the declared return type is mandatory — so requiring a tail whenever a return type is declared is a semantic check, not a parse-time one. A function body can read `let`s from any enclosing scope (top-level, or an outer function), i.e. it closes over outer bindings; a same-named parameter or local `let` shadows the outer one.
   - **Retired, not resolved:** an earlier iteration of this item asked what a call `name(...)` should produce when a function both `yield`s and has a tail. That question is moot now — `yield`/`YieldStatement` have been removed from the grammar entirely (§8.2), rather than answered, since Minab has no iterator/generator protocol for a caller to consume a yielded sequence against in the first place. If something like `yield` returns, it needs its own design pass once iterators exist, not a reinstatement of this same keyword with the same open question attached.
10. ~~**`&` enforcement is semantic, not grammatical.**~~ **Resolved, then revised 2026-09-24 (§5.3, §5.3.1):** the first answer kept a grammar split between bare calls `Name(...)` (built-ins only) and `&name(...)` calls (user functions only), and reserved the eight built-in names. That is revised: `&` is removed from the language before any release. A user function is called `name(...)`, like a built-in (decisions D10, D11). The type checker looks the name up as a built-in first, then as a declared `fn`. Built-in names are ALL UPPERCASE and a `fn` name needs a lowercase letter, so a future built-in cannot collide with existing code; a `let` or parameter may not reuse a function's name, and a `fn` may not reuse a table name.
11. ~~**What does a scalar return type mean for a `Query`-tailed function?**~~ **Resolved (§8.6):** a `Query`-tailed function's result is `JSON` — a JSON array of whatever its `SELECT` produces (an array of objects for `SELECT *`, an array of that column's value type for a single-column `SELECT`). Its declared return type must therefore be `JSON`, checked once at the `FunctionDecl`, not per call site. A plain-`Expression`-tailed function is unaffected, scalar-valued exactly as declared.
12. ~~Should `if`/`else` branches accept a block, the way `switch` arms do?~~ **Resolved (§9.1):** `if`/`else` branches are now both `Block` (statements plus a tail), matching `switch` arms. No remaining asymmetry between the two.
13. **No constants (post-1.0).** `let` is mutable by default (§9.3) — Minab currently has no way to declare a binding that can't be reassigned. Not in 1.0. Later, a `const`-style immutable declaration may be added, as a modifier on `let` or a separate keyword.
14. ~~`if` as a statement.~~ **Resolved (§9.1.1):** added as `if!`/`IfStatement` — a distinct keyword from `if`/`IfExpr`, resolved at the lexer level (same longest-match mechanism as `isnot` vs. `is`), so there's no ambiguity between "one more `BodyStatement`" and "the tail." `else`/`else if` inside an `if!` reuse plain `if` (`IfStatementElse`), safe since that position is only reached after already committing to the statement form.
15. ~~`ref`/`collection` nullability marker.~~ **Resolved (§7.7):** not a syntax question — Minab has no schema-declaration syntax of its own, so there's nowhere to write a marker. Static nullability for a `ref` field is instead fetched from the real schema via the scope provider (the same channel that already resolves table/column metadata), and only that real `NOT NULL` fact determines whether traversal through a given `ref` is typed nullable — not a uniform "every `ref` is maybe-null" assumption. Runtime behavior doesn't change based on this either way: a `ref` propagates `null` defensively on traversal regardless of what the schema promised, per rule 1 above.
16. ~~Ordering comparisons and `IN` against `null`.~~ **Resolved (§7.7):** `null` is a valid operand only for `is`/`isnot`/`==`/`!=` — ordering comparisons (`<`/`>`/`<=`/`>=`) and `LIKE` against `null` are a semantic error, not `false` and not three-valued. `IN` against a list containing `null` is fine, precisely because `IN` is defined as repeated `==` under the hood.
17. ~~**Vivify (`!`) on a `collection` path step.**~~ **Resolved (D24, §9.3):** `!` on a `collection` step is the check error `type.vivifyOnCollection`, because a `collection` is never `null` (§7.7). The check is in, and the writes run (§10.4).
18. ~~Path-assignment target parsing — needs empirical verification.~~ **Resolved (2026-09-13):** run through Langium for real (`langium generate` + `tsc -b`, both clean, no ambiguity reported for this) and covered by dedicated parse tests (`AssignmentStatement` targets ranging from a bare name to `.a!.b.c!.d.e!` and a mid-path `[filter]`, including one sitting inside an `if`-expression branch right before that branch's own tail). The reasoning holds: `Postfix`'s deterministic, self-terminating parse followed by a single-token operator check is a fundamentally different shape from the original §6.3 bug. (Empirical verification during this same pass did turn up three *other* real defects — a clause-order regression, a missing `vivify` flag, and an `isnot` misuse — see `docs/roadmap.md` Phase 1 for detail; none of them were this specific risk.)
