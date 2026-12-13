module.exports = async function readFeed(fetchPage, take) {
	const page = await fetchPage(null);
	return page.items.slice(0, take);
};
