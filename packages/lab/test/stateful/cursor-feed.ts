export const control = {
	file: "feed.cjs",
	reference: `module.exports = async function readFeed(fetchPage,take){
    if(!Number.isInteger(take)||take<0)throw new RangeError();
    const cursors=new Set();
    const result=new Map();
    let cursor=null;
    while(result.size<take){
        if(cursors.has(cursor))throw Object.assign(new Error(),{code:"CURSOR_LOOP"});
        cursors.add(cursor);
        const page=await fetchPage(cursor);
        for(const item of page.items){
            if(!result.has(item.id))result.set(item.id,item);
            if(result.size===take)break;
        }
        if(page.next===null)break;
        cursor=page.next;
    }
    return [...result.values()];
};`,
	mutants: [
		["integer limit", "!Number.isInteger(take)||take<0", "take<0"],
		["zero calls", "while(result.size<take)", "while(result.size<take||!cursors.size)"],
		["empty cursor", "if(page.next===null)", "if(!page.next)"],
		["empty page", "if(page.next===null)", "if(page.next===null||!page.items.length)"],
		["first item wins", "if(!result.has(item.id))result.set(item.id,item);", "result.set(item.id,item);"],
		["mid-page limit", "if(result.size===take)break;", ""],
		["cycle signal", 'throw Object.assign(new Error(),{code:"CURSOR_LOOP"});', "break;"],
		["upstream errors", "await fetchPage(cursor)", "await fetchPage(cursor).catch(()=>({items:[],next:null}))"],
		["input ownership", "for(const item of page.items)", "for(const item of page.items.splice(0))"],
	],
} as const;
