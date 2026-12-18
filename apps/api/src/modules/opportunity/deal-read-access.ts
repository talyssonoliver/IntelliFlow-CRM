/**
 * Who can open a deal, as one filter.
 *
 * Today that is anyone in the deal's tenant (tenantProcedure, with the tenant in the filter)
 * while the deal is not in the trash. An archived deal stays readable; no ownership or role
 * rule limits reading a deal.
 *
 * The deal page (opportunity.getById) and the deal's files (listFiles, fileUrl) read through this
 * filter, so who may open a deal's files cannot drift from who may open the deal: tighten it here
 * and both follow.
 */
export interface ReadableDealWhere {
  id?: string;
  tenantId: string;
  deletedAt: null;
}

export function readableDealWhere(tenantId: string, id?: string): ReadableDealWhere {
  return id === undefined ? { tenantId, deletedAt: null } : { id, tenantId, deletedAt: null };
}
