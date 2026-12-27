// Drain sibling jobs on failure before releasing shared browser or build outputs.
export async function together(jobs) {
  const results = await Promise.allSettled(jobs)
  const failures = results.filter(result => result.status === 'rejected')
  if (failures.length) throw new AggregateError(failures.map(result => result.reason), 'Checks failed')
  return results.map(result => result.value)
}
