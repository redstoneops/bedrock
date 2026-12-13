async function collect(jobs, limit, fetchOne) {
  const output = []
  for (const job of jobs) {
    output.push(await fetchOne(job))
  }
  return output
}
module.exports = { collect }
