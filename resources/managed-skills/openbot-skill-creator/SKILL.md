---
name: openbot-skill-creator
description: Create or revise a reusable local OpenBot skill when the user asks to save a workflow, or when Automatic Skill Learning allows you to save a verified method. Use the local skill tools to register it.
---

# Create a local skill

Identify when the skill should apply. When the user asks to teach you a method, use the user's steps and demonstrated result as evidence. When learning automatically, use verified recurring work, a lasting correction, or a demonstration with a known outcome. Ask only for missing information that changes the requested result. Skip automatic learning when the task is a one-off or there is no reliable evidence.

1. Call `list_local_skills` to check for an existing skill. For a revision, call `read_local_skill` and keep its ID, name, and `version` (the revision number used as `expectedRevision`). Its archivePath points to the saved bundle; extract a working copy inside your workspace, never edit the library directly.
2. Prepare a separate folder inside your current workspace. Do not edit installed copies in `.agents/skills` or `.claude/skills` to publish a revision.
3. Write `SKILL.md` with YAML frontmatter containing `name` (up to 80 characters) and `description` (up to 500). The description says what the skill does and when to use it. Optional `example-prompt` contains a sample user request up to 1,000 characters.
4. Write concise Markdown instructions with the intended outcome, steps, decisions and a way to verify success. Write the steps that worked. Replace details of one run, such as an account, channel, repository or local path, with inputs to resolve at use time. Keep only what a later agent needs. Creating a skill does not authorize publishing, sending messages, or other external actions.
5. Keep an automatically learned addition in `SKILL.md`. For an explicit request, add `scripts/`, `references/`, or `assets/` only when needed. Keep existing helper files on revision. Link references from the entrypoint and explain when to read them. A PNG at `assets/icon.png` (up to 512 KB) supplies the preview logo. Do not include secrets, environment files, dependencies, symlinks, or archives. Limit the bundle to 200 files and 10 MB expanded.
6. Check the instructions against a representative request. Inspect scripts for safety and test them only within the user's authorized scope. Registration does not execute scripts.
7. Call `create_skill` with the workspace-relative folder path, or `revise_skill` with the ID, expectedRevision, and folder path. When learning automatically, set `learnedFrom` to `repeat`, `correction`, or `demonstration`. On success, give the user the skill's name, revision and when to use it.

Creation saves to the shared library and installs for the current agent. Other agents can add a shared skill when asked. A revision preserves previous versions and updates only the current agent's installed copy. Use `install_local_skill` with an exact revision only when the user asks to add or update the skill. If a revision conflict occurs, read the latest version and reconcile the changes before retrying. If the library saved the skill but installation failed, report its revision and use it to recover the installation.
