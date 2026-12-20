const m=require('./package.json'),fs=require('fs'),z=require('zlib')
const esc=s=>String(s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]))
function zip(entries){
 const data=[],central=[]
 let offset=0
 for(const [name,val] of Object.entries(entries)){
  const b=Buffer.from(val),n=Buffer.from(name),c=z.deflateRawSync(b),h=Buffer.alloc(30)
  h.writeUInt32LE(0x04034b50);h.writeUInt16LE(20,4);h.writeUInt16LE(8,8);h.writeUInt16LE(0x5c21,12)
  h.writeUInt32LE(z.crc32(b),14);h.writeUInt32LE(c.length,18);h.writeUInt32LE(b.length,22);h.writeUInt16LE(n.length,26)
  const f=Buffer.alloc(46);f.writeUInt32LE(0x02014b50);f.writeUInt16LE(20,4);h.copy(f,6,4);f.writeUInt32LE(offset,42)
  data.push(h,n,c);central.push(f,n);offset+=h.length+n.length+c.length
 }
 const tail=Buffer.alloc(22),dir=Buffer.concat(central);tail.writeUInt32LE(0x06054b50)
 tail.writeUInt16LE(central.length/2,8);tail.writeUInt16LE(central.length/2,10)
 tail.writeUInt32LE(dir.length,12);tail.writeUInt32LE(offset,16)
 return Buffer.concat([...data,dir,tail])
}
const files=['package.json','extension.js','agents.js','antigravity.js','mailbox.js','mcp.js','native-panel.ps1','register-mcp.js','README.md','icon.png']
const entries={}
for(const f of files)entries['extension/'+f]=fs.readFileSync(f)
entries['[Content_Types].xml']='<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'+Object.entries({vsixmanifest:'text/xml',js:'application/javascript',html:'text/html',json:'application/json',md:'text/markdown',ps1:'text/plain',png:'image/png'}).map(([e,t])=>'<Default Extension="'+e+'" ContentType="'+t+'"/>').join('')+'</Types>'
entries['extension.vsixmanifest']=`<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011"><Metadata><Identity Language="en-US" Id="${esc(m.name)}" Version="${esc(m.version)}" Publisher="${esc(m.publisher)}"/><DisplayName>${esc(m.displayName)}</DisplayName><Description xml:space="preserve">${esc(m.description)}</Description><Tags>agents,mcp</Tags><Categories>Other</Categories><GalleryFlags>Public</GalleryFlags><Properties><Property Id="Microsoft.VisualStudio.Code.Engine" Value="${esc(m.engines.vscode)}"/><Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="ui"/><Property Id="Microsoft.VisualStudio.Code.ExecutesCode" Value="true"/></Properties></Metadata><Installation><InstallationTarget Id="Microsoft.VisualStudio.Code"/></Installation><Dependencies/><Assets><Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true"/><Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true"/></Assets></PackageManifest>`
const out=m.name+'-'+m.version+'.vsix'
fs.writeFileSync(out,zip(entries))
console.log(out)
