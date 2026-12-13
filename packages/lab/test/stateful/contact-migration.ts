export const control = {
	file: "migrate.cjs",
	reference: `module.exports=function migrate(db){
    const version=db.prepare("PRAGMA user_version").get().user_version;
    if(version===2)return;
    if(version!==1)throw Object.assign(new Error(),{code:"UNSUPPORTED_VERSION"});
    db.exec("BEGIN");
    try{
        db.exec("CREATE TABLE contacts(id INTEGER PRIMARY KEY,team TEXT NOT NULL,email TEXT NOT NULL,updated_at INTEGER NOT NULL,enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),UNIQUE(team,email))");
        const invalid=db.prepare("SELECT 1 FROM imports WHERE trim(email)=''").get();
        if(invalid)throw Object.assign(new Error(),{code:"INVALID_EMAIL"});
        db.exec("INSERT INTO contacts SELECT id,team,lower(trim(email)),updated_at,enabled FROM (SELECT *,row_number() OVER (PARTITION BY team,lower(trim(email)) ORDER BY updated_at DESC,id DESC) AS pos FROM imports) WHERE pos=1");
        db.exec("DROP TABLE imports; PRAGMA user_version=2; COMMIT");
    }catch(error){
        db.exec("ROLLBACK");
        throw error;
    }
};`,
	mutants: [
		["future version", "if(version!==1)", "if(version<1)"],
		["repeat launch", "if(version===2)return;", ""],
		["blank address", "if(invalid)", "if(invalid===null)"],
		["preserve input on failure", 'db.exec("ROLLBACK");', 'db.exec("COMMIT");'],
		["group scope", "PARTITION BY team,", "PARTITION BY "],
		["group normalization", "PARTITION BY team,lower(trim(email))", "PARTITION BY team,email"],
		["latest timestamp", "updated_at DESC,id DESC", "id DESC"],
		["largest ID tie", "updated_at DESC,id DESC", "updated_at DESC,id ASC"],
		["enforce unique", "),UNIQUE(team,email))", "))"],
		["retain enabled constraint", "CHECK(enabled IN (0,1)),UNIQUE", ",UNIQUE"],
		["preserve disabled", "updated_at,enabled FROM (", "updated_at,1 FROM ("],
		["retire old table", "DROP TABLE imports; ", ""],
	],
} as const;
