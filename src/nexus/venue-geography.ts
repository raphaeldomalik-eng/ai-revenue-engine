type Market = 'GB' | 'ZA';
type Observation = {fieldName:string; value:unknown};

// Only explicit country fields or postal-address evidence can veto identity.
// Marketing copy, domain suffixes and the language of a page are not countries.
const regions = new Intl.DisplayNames(['en'], {type:'region', fallback:'none'});
const aliases = new Map<string,string>([
  ['uk','GB'], ['united kingdom','GB'], ['great britain','GB'], ['england','GB'],
  ['scotland','GB'], ['wales','GB'], ['northern ireland','GB'], ['gbr','GB'],
  ['rsa','ZA'], ['zaf','ZA'], ['usa','US'], ['united states of america','US']
]);
for (const a of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') for (const b of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
  const code = a + b, name = regions.of(code);
  if (name && code !== 'ZZ') {
    if (!aliases.has(code.toLowerCase())) aliases.set(code.toLowerCase(), code);
    if (!aliases.has(name.toLowerCase())) aliases.set(name.toLowerCase(), code);
  }
}
function countryCode(value:string) {
  return aliases.get(value.trim().toLowerCase().replace(/\./g,''));
}
const stateCode = '(?:A[KLRZ]|C[AOT]|D[CE]|FL|GA|HI|I[ADLN]|K[SY]|LA|M[ADEINOST]|N[CDEHJMVY]|O[HKR]|PA|RI|S[CD]|T[NX]|UT|V[AT]|W[AIVY])';
const americanPostal = new RegExp('\\b'+stateCode+',?\\s+\\d{5}(?:-\\d{4})?\\b','i');
const americanLocality = new RegExp(',\\s*'+stateCode+'\\b(?=\\s*[·•,|]|$)');
export function foreignSearchLocation(snippet:string,market:Market){
  // Only use address-like fragments. "Contact us" conveys no location.
  return americanPostal.test(snippet)||americanLocality.test(snippet)||
    (snippet.includes(',')&&foreignAddress(snippet,market));
}
export function foreignAddress(value:string, market:Market):boolean {
  if (americanPostal.test(value)) return true;
  const end = value.trim().split(/[,;\n]/).at(-1)!;
  const code = countryCode(end) ?? countryCode(end.match(/\b(?:United States(?: of America)?|United Kingdom|South Africa|USA)$/i)?.[0] ?? '');
  return !!code && code !== market;
}
export function countryConflict(facts:unknown[], market:Market):boolean {
  return facts.some(fact => {
    if (!fact || typeof fact !== 'object') return false;
    const {fieldName}=fact as Observation;
    let {value}=fact as Observation;
    if (fieldName === 'address' && typeof value === 'string') return foreignAddress(value, market);
    if (fieldName === 'address' && value && typeof value === 'object') {
      value = (value as Record<string,unknown>).addressCountry;
    } else if (!['country','countryCode','addressCountry'].includes(fieldName)) return false;
    if (value && typeof value === 'object') value = (value as Record<string,unknown>).name;
    return typeof value === 'string' && !!value.trim() && countryCode(value) !== market;
  });
}
