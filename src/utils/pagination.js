export function parsePagination(query = {}, { defaultLimit = 20, maxLimit = 50 } = {}) {
  const rawPage = Number.parseInt(query.page, 10);
  const rawLimit = Number.parseInt(query.limit, 10);
  const page = Number.isFinite(rawPage) && rawPage > 0 ? rawPage : 1;
  const limit =
    Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, maxLimit) : defaultLimit;

  return { page, limit, skip: (page - 1) * limit };
}

export function paginated(items, { page, limit, total }) {
  return {
    items,
    page,
    limit,
    total,
    hasMore: page * limit < total,
  };
}
