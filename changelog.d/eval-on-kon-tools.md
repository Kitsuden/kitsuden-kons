- **The agent eval measures the kons' own MCP tools.** Its 15 cases called hand-written tools
  (`tierlist_create`, `tournament_create`, `broadcast_create_match`…) that the agnostic core no
  longer has, so the oracle scored 0 of 15.
  - The agent now gets what the MCP server gives it for kon-tierlist, kon-esports and
    kon-broadcast: each operation as a tool, built by the core's `mcpTool`, plus
    `kitsuden_guide` (122 tools). A call becomes the operation's request through the core's
    `requestFromArguments` and goes to the kon's router.
  - The oracle and the setups use the same tools: the oracle scores 15/15 again and the null
    agent 0/15.
  - `run.ts` used to default `DATABASE_URL` to `localhost:5432`. It now drops any database URL
    from the environment and points at port 1, which never answers: the kons run on PGlite and
    the core's db module on pg-mem.
  - The harness has a `tsconfig.json` that extends `tsconfig.kons.json`, and it typechecks.
