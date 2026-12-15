// Shared TEST fixtures for the performance-method fields (estimate, codegen, fair_comparison, bound_check).
// Not a test file and not used at runtime. The defaults are the honest "unknown" forms the engine accepts
// everywhere, so fixtures whose point is elsewhere stay valid under estimate_policy=required without
// inventing numbers: bound_ns null + bound_basis "unknown" + unknown_reason; codegen_unavailable.
export const FIXTURE_UNKNOWN = 'test fixture: no bound computed (no same-arch figure in this fixture)';
export const validEstimate = (over = {}) => ({ bucket_class: 'mixed', critical_path: 'unknown', resource_bound: 'unknown', bound_ns: null,
  bound_basis: 'unknown', unknown_reason: FIXTURE_UNKNOWN, vs_baseline: 'unknown', decision: 'implement', ...over });
/** Add a valid estimate to a proposal unless it already states one (or estimate_unavailable). */
export const withEstimate = p => (p.estimate !== undefined || p.estimate_unavailable !== undefined ? p : { ...p, estimate: validEstimate() });
export const CODEGEN_UNAVAILABLE = 'test fixture: no ISA dumped (CPU-only test)';
/** Add codegen_unavailable to a frozen candidate descriptor unless it already carries codegen. */
export const withCodegen = d => (d.codegen !== undefined || d.codegen_unavailable !== undefined ? d : { ...d, codegen_unavailable: CODEGEN_UNAVAILABLE });
export function validCodegen(isaPath, checkedBy = 'opt-0', over = {}) {
  return { registers: { vgpr: 96, agpr: 0, sgpr: 40 }, scratch_or_spill_bytes: 0, lds_bytes: 16384, occupancy_waves: 4,
    global_access_widths: '128-bit global loads and stores', wait_placement_notes: 'one wait before the first dependent use', isa_artifact: isaPath, checked_by: checkedBy, ...over };
}
export const FAIR_ITEMS = ['interleaved_ab', 'resolved_runtime_path', 'dispatcher_choice', 'cold_cache_rotation', 'clock_throttle_checked', 'profilers_off_in_timing', 'whole_chain', 'chained_drift'];
export function fairComparison(kernel, over = {}) {
  const out = Object.fromEntries(FAIR_ITEMS.map(k => [k, { status: 'done', note: `fixture ${k}` }]));
  out.resolved_runtime_path = { status: 'done', note: 'fixture: executed module resolved', path: `build/${kernel?.id ?? 'k'}.co`, code_object_sha256: kernel?.code_object_sha256 };
  return { ...out, ...over };
}
export function boundCheck(latency, boundNs = null, over = {}) {
  return { bound_ns: boundNs, measured_ns: { ...(latency ?? {}) }, gap_note: 'fixture: no numeric bound to compare', ...over };
}
/** Add fair_comparison + bound_check to VALID evidence unless already given. */
export function withFair(ev, boundNs = null) {
  if (ev?.measurement !== 'VALID' || ev.fair_comparison !== undefined || ev.bound_check !== undefined) return ev;
  return { ...ev, fair_comparison: fairComparison(ev.kernel), bound_check: boundCheck(ev.latency_ns, boundNs) };
}
