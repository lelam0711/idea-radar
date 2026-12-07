export function filterMerchIdeas(ideas, { query = '', status = 'ACTIVE', source = '', sort = 'updated_desc' } = {}) {
  const text = query.trim().toLocaleLowerCase();
  const numeric = item => sort === 'sales_desc' ? item.metadata?.sales30d : sort === 'price_desc' ? item.metadata?.price : null;
  return (ideas || []).filter(item => {
    if (status === 'ACTIVE' && ['ARCHIVED', 'IGNORED'].includes(item.workflowStatus)) return false;
    if (!['ACTIVE', 'ALL'].includes(status) && item.workflowStatus !== status) return false;
    if (source && !(item.sourceQueries || []).includes(source)) return false;
    return !text || [item.source?.title, item.source?.productId, item.metadata?.brand, item.notes, ...(item.sourceQueries || [])].join(' ').toLocaleLowerCase().includes(text);
  }).sort((a,b) => {
    if (['sales_desc','price_desc'].includes(sort)) {
      const left = numeric(a), right = numeric(b);
      if (left == null && right != null) return 1;
      if (left != null && right == null) return -1;
      if (Number(left) !== Number(right)) return Number(right) - Number(left);
    }
    return String(b.lastUpdatedAt || '').localeCompare(String(a.lastUpdatedAt || '')) || a.candidateId.localeCompare(b.candidateId);
  });
}

export function mergeIdeaInputs(existing, candidates, librarySource) {
  const result = [...(existing || [])];
  const ids = new Set(result.map(item => item.candidateId));
  for (const candidate of candidates || []) {
    if (!candidate?.candidateId || ids.has(candidate.candidateId)) continue;
    const image = candidate.source?.originalImageUrl || candidate.source?.imageUrl;
    if (!/^https?:\/\//i.test(image || '')) continue;
    result.push({ ...structuredClone(candidate), librarySource, addedToPromptLabAt: new Date().toISOString() });
    ids.add(candidate.candidateId);
  }
  return result;
}
