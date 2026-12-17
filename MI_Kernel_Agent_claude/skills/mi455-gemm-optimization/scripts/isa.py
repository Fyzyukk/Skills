"""Shared instruction classes for gfx1250 static listings and decoded ATT rows."""


def classify(op):
    op = op.lower()
    if op.startswith(("v_mfma", "v_smfmac", "v_accvgpr")):
        raise ValueError(f"{op} is not a gfx1250 GEMM instruction; check the artifact/target")
    if op.startswith("v_wmma_ld_scale"):
        return "scale_load"
    if op.startswith("v_wmma_"):
        return "wmma"
    if op.startswith("v_swmmac_"):
        return "swmmac"
    if op.startswith("tensor_load"):
        return "tdm_load"
    if op.startswith("tensor_store"):
        return "tdm_store"
    if "barrier" in op:
        return "lds_barrier" if op.startswith("ds_") else op
    if op.startswith(("s_wait_", "s_waitcnt", "s_set_vgpr_msb", "s_delay_alu")):
        return op
    if "_async_to_lds" in op:
        return "async_load"
    if "_async_from_lds" in op:
        return "async_store"
    for prefix in ("ds_load_tr", "ds_load", "ds_store", "ds_atomic", "scratch_", "global_load_tr",
                   "cluster_load", "global_load", "global_store", "buffer_load", "buffer_store",
                   "flat_load", "flat_store", "s_load"):
        if op.startswith(prefix):
            return prefix.rstrip("_")
    if op.startswith(("s_branch", "s_cbranch")):
        return "branch"
    if op.startswith("v_"):
        return "valu_other"
    if op.startswith("s_"):
        return "salu_other"
    return "other"
