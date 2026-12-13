function plan(items) {
  return items.sort((a, b) => a.name.localeCompare(b.name)).map(item => item.name);
}
module.exports = plan;
