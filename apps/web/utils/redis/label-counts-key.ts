export function getLabelCountsCacheKey(emailAccountId: string) {
  return `label-counts:${emailAccountId}`;
}
