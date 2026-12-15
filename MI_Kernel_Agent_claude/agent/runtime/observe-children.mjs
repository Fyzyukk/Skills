// LEGACY (DSH 0.1.x). Targets APIs removed in DSH 0.2.1; do not mount. See dsh_plugin/README.md.
// DSH continuable children have durable session identities in the parent's
// subagent catalog. They are NOT ctx.jobs Tasks. Listing failure is UNKNOWN.
export async function observeDirectChildren(ctx, ownerSessionIds, excludeIds = new Set()) {
  if (!ctx.subagents || !ctx.agents) {
    throw new Error('DSH subagent catalog and Agent registry are required');
  }
  const seen = new Set();
  const children = [];
  for (const owner of ownerSessionIds) {
    const id = String(owner);
    if (seen.has(id)) continue;
    seen.add(id);
    // listChildren reads the durable parent-owned catalog even when the child
    // itself has settled and left the live Agent registry.
    const rows = await ctx.subagents.listChildren(owner);
    for (const row of rows) {
      if (excludeIds.has(String(row.id)) || row.mode !== 'continuable') continue;
      const resident = ctx.agents.get(row.id);
      children.push({ id: String(row.id), owner: id, mode: 'continuable',
        activity: resident?.status === 'running' ? 'running' : 'inactive' });
    }
  }
  return children;
}
