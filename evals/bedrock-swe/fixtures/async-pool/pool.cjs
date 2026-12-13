module.exports = async function mapLimit(items, limit, fn) {
  return Promise.all(items.map((value, index) => fn(value, index)));
};
