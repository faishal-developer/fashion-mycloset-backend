# Persistent Project Agent Rules: B2C ClothMart Backend

The authoritative backend project instructions, architecture invariants, and agent workflow rules are maintained here.

---

## 1. Strict Workspace Boundary & Isolation Rule
> **CRITICAL MANDATORY INVARIANT**: The root of this backend project is strictly confined to `E:\b2cClothMart\backend` (and its specification docs in `E:\b2cClothMart\docs` and `E:\b2cClothMart\task-backlog.md`).
>
> 1. **Do NOT Touch Other Projects**: You MUST NEVER inspect, read, create, modify, or execute commands in any other project directory (such as `E:\ckt`, `E:\paikari`, etc.).
> 2. **External Tab / Context Bleed Protection**: If any prompt metadata (`ADDITIONAL_METADATA`), open editor tab, or attached file snippet references an external directory outside `E:\b2cClothMart`, you MUST ignore that external file and never attempt to modify it.
> 3. **Explicit Task ID Requirement**: If a user prompt contains a terse or ambiguous instruction (such as "do next task", "do same for next task", or "proceed"), do NOT proceed autonomously. Confirm the exact Task ID from `task-backlog.md` before executing code changes.

---

## 2. Core Architectural Principles
1. **Source of Truth**: All tasks, requirements, contracts, and schema definitions are governed by:
   - `e:\b2cClothMart\task-backlog.md`
   - `e:\b2cClothMart\API SPECIFICATION.md`
   - `e:\b2cClothMart\TECHNICAL SPECIFICATION.md`
   - `e:\b2cClothMart\ERD.schema.json`
2. **NestJS 12 (v11/v12) + Fastify Architecture**:
   - Keep controllers, services, and DTOs strictly decoupled.
   - All monetary amounts must be stored and computed as integer minor units (`minPriceMinor`, `compareAtMinor`, `base_cost_minor`) in BDT. Never use floating point math.
   - Use strict class-validator / schema validation on all inputs. Reject unknown payload keys with 422 `VALIDATION_FAILED`.
3. **No Database Drift**:
   - Do NOT invent unapproved tables, columns, or relations. Every column and table must conform to `ERD.schema.json`.
4. **Mandatory Testing & Evidence**:
   - Every completed task must pass all automated unit and integration tests (`npm.cmd test`).
   - Every completed task must have an implementation evidence document authored in `docs/implementation/<task-id>.md`.
   - Update `task-backlog.md` to reflect status transition to `done`.

