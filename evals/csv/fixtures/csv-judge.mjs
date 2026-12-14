import {deepStrictEqual as eq, throws} from 'node:assert'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
const {parseCsv: parse} = await import(pathToFileURL(resolve(process.argv[2],'csv.mjs')))
const fixtures = [
 ['', []], ['\ufeff', []], ['\n', [['']]], ['\r\n\r\n', [[''], ['']]],
 ['\ufeffA,B,C\r\n0," a "" b "" ","z\r\nx"\r\n', [['A','B','C'],['0',' a " b " ','z\r\nx']]],
 [' ""',SyntaxError], ['A"b', SyntaxError], ['"x" ',SyntaxError], ['"A"\n"',SyntaxError],
 ['",",",\n",\n\n,,""', [[',',',\n',''],[''],['','','']]],
 ['"a\n東京", 🚀 ,1,\ufeffx,', [['a\n東京',' 🚀 ','1','\ufeffx','']]],
 ['\ufeff\ufeff"bad"', SyntaxError], ['""",x"', [['",x']]],['""""', [['"']]],['"x"y,',SyntaxError],
]
for(const [i,[s,r]] of fixtures.entries()) r===SyntaxError ? throws(()=>parse(s),SyntaxError,'case '+i) : eq(parse(s),r,'case '+i)
const grid = ['a','b,c','x"','"""','\r\n','a\nb','   ','ζ','🧪,⛄','']
let rows=grid.flatMap((u,i)=>grid.map((v,j)=>[u,v,grid[(i+j)%grid.length]]))
for(const sep of ['\n','\r\n']) for(const end of ['',sep]){
 const encoded=rows.map(row=>row.map(field=>'"'+field.replaceAll('"','""')+'"').join(',')).join(sep)+end
 eq(parse(encoded),rows)
}
console.log('15 examples and 4 x 100 round-trip rows passed')
