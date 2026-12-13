export const control = {
	file: "apply.cjs",
	reference: `module.exports=function apply(db,events){
    db.exec("SAVEPOINT intake");
    let applied=0,skipped=0;
    try{
        const seen=db.prepare("SELECT sku,delta FROM receipts WHERE id=?");
        const get=db.prepare("SELECT qty FROM stock WHERE sku=?");
        const set=db.prepare("INSERT INTO stock VALUES (?,?) ON CONFLICT(sku) DO UPDATE SET qty=excluded.qty");
        const log=db.prepare("INSERT INTO receipts VALUES (?,?,?)");
        for(const {id,sku,delta} of events){
            const prior=seen.get(id);
            if(prior){
                if(prior.sku!==sku||prior.delta!==delta)throw Object.assign(new Error(),{code:"CONFLICT"});
                skipped++;
                continue;
            }
            const qty=(get.get(sku)?.qty??0)+delta;
            if(qty<0)throw Object.assign(new Error(),{code:"UNDERFLOW"});
            set.run(sku,qty);
            log.run(id,sku,delta);
            applied++;
        }
        db.exec("RELEASE intake");
        return {applied,skipped};
    }catch(error){
        db.exec("ROLLBACK TO intake; RELEASE intake");
        throw error;
    }
};`,
	mutants: [
		["durable idempotency", "const prior=seen.get(id);", "const prior=applied?seen.get(id):undefined;"],
		[
			"deduplicate before underflow",
			"if(prior){",
			"if(prior){if((get.get(sku)?.qty??0)+delta<0)throw new RangeError();",
		],
		["SKU conflict", "prior.sku!==sku||prior.delta!==delta", "prior.delta!==delta"],
		["delta conflict", "prior.sku!==sku||prior.delta!==delta", "prior.sku!==sku"],
		["new SKUs", "set.run(sku,qty);", "if(get.get(sku))set.run(sku,qty);"],
		["keep empty stock", "set.run(sku,qty);", 'set.run(sku,qty);db.exec("DELETE FROM stock WHERE qty=0");'],
		["negative intermediate", 'if(qty<0)throw Object.assign(new Error(),{code:"UNDERFLOW"});', "if(qty<0)continue;"],
		["rollback on failure", "ROLLBACK TO intake; RELEASE intake", "RELEASE intake"],
		[
			"outer transaction",
			'db.exec("RELEASE intake");',
			'db.exec("RELEASE intake"); if(db.isTransaction)db.exec("COMMIT");',
		],
	],
} as const;
