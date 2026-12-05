import csv, sys, collections
src, out = sys.argv[1], sys.argv[2]
rows = list(csv.reader(open(src, encoding='utf-8', errors='replace')))
file_date = rows[0][1]
hdr = rows[1]
data = [dict(zip(hdr, r)) for r in rows[2:] if len(r) > 5]
geo = [d for d in data if d['IN_SERVICE'] == 'Y' and d['USE'] == 'G']

NY, CHI, DEN, LA = 'America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles'
US = {'E': [NY], 'C': [CHI], 'M': [DEN], 'P': [LA], 'EC': [NY, CHI], 'CM': [CHI, DEN], 'MP': [DEN, LA], 'PM': [DEN, LA],
      'AK': ['America/Anchorage'], '(UTC-10)': ['Pacific/Honolulu']}
CA = {'E': ['America/Toronto'], 'C': ['America/Winnipeg'], 'M': ['America/Edmonton'], 'P': ['America/Vancouver'],
      'A': ['America/Halifax'], 'N': ['America/St_Johns'], 'PM': ['America/Vancouver', 'America/Edmonton'],
      'CE': ['America/Winnipeg', 'America/Toronto']}
COUNTRY = {
    'BAHAMAS': 'America/Nassau', 'BARBADOS': 'America/Barbados', 'ANGUILLA': 'America/Anguilla',
    'ANTIGUA/BARBUDA': 'America/Antigua', 'BRITISH VIRGIN ISLANDS': 'America/Tortola', 'CAYMAN ISLANDS': 'America/Cayman',
    'BERMUDA': 'Atlantic/Bermuda', 'GRENADA': 'America/Grenada', 'TURKS & CAICOS ISLANDS': 'America/Grand_Turk',
    'JAMAICA': 'America/Jamaica', 'MONTSERRAT': 'America/Montserrat', 'SINT MAARTEN': 'America/Lower_Princes',
    'ST.LUCIA': 'America/St_Lucia', 'DOMINICA': 'America/Dominica', 'ST. VINCENT & GRENADINES': 'America/St_Vincent',
    'DOMINICAN REPUBLIC': 'America/Santo_Domingo', 'TRINIDAD & TOBAGO': 'America/Port_of_Spain',
    'ST. KITTS & NEVIS': 'America/St_Kitts',
}
# Places where the NANPA letter alone gives the wrong clock (no daylight saving, or a second zone the letter leaves out).
LOC = {'AZ': ['America/Phoenix'], 'PR': ['America/Puerto_Rico'], 'VI': ['America/St_Thomas'], 'GU': ['Pacific/Guam'],
       'CNMI': ['Pacific/Saipan'], 'AS': ['Pacific/Pago_Pago'], 'SASKATCHEWAN': ['America/Regina']}
CODE = {
    '928': ['America/Phoenix', DEN],             # Navajo Nation keeps daylight saving
    '775': [LA, DEN],                            # West Wendover runs on Mountain time
    '907': ['America/Anchorage', 'America/Adak'],
    '709': ['America/St_Johns', 'America/Halifax'],  # most of Labrador is on Atlantic time
    '879': ['America/St_Johns', 'America/Halifax'],
    '867': ['America/Whitehorse', 'America/Edmonton', 'America/Winnipeg', 'America/Toronto'],
}
# Places that keep a different clock from the rest of their area code. Added on top, and shared with overlays.
EXTRA = {
    '306': ['America/Edmonton', 'America/Winnipeg'],   # Lloydminster keeps Alberta time; Creighton and Denare Beach keep Manitoba's
    '334': [NY],                                       # Phenix City, Alabama, keeps Eastern time
    '580': [DEN],                                      # Kenton, Oklahoma, keeps Mountain time
    '418': ['America/Blanc-Sablon', 'America/Halifax'],  # Lower North Shore and Magdalen Islands keep Atlantic time
}

out_map, problems = {}, []
for d in geo:
    npa, loc, country, tz = d['NPA_ID'], d['LOCATION'], d['COUNTRY'], d['TIME_ZONE']
    z = CODE.get(npa) or LOC.get(loc) or (LOC.get(country) if country in LOC else None)
    if not z and country in COUNTRY: z = [COUNTRY[country]]
    if not z and country == 'CANADA': z = CA.get(tz)
    if not z and country == 'US': z = US.get(tz)
    if not z: problems.append((npa, loc, country, tz)); continue
    out_map[npa] = list(z) + [x for x in EXTRA.get(npa, []) if x not in z]

# Codes that overlay each other serve the same ground, so they share every zone (NANPA lists 930 as Eastern
# only though its parent 812 is Eastern and Central, and 986 as Pacific only though 208 is Mountain and Pacific).
complexes = collections.defaultdict(list)
for d in geo:
    key = (d['OVERLAY_COMPLEX'] or '').replace(' ', '')
    if key and d['NPA_ID'] in out_map: complexes[key].append(d['NPA_ID'])
for members in complexes.values():
    union = []
    for npa in members:
        for z in out_map[npa]:
            if z not in union: union.append(z)
    for npa in members:
        if out_map[npa] != union: print('overlay widened', npa, out_map[npa], '->', union)
        out_map[npa] = union

if problems:
    sys.exit(f'UNMAPPED in-service codes, map not written: {problems}')

groups = collections.OrderedDict()
for npa in sorted(out_map):
    groups.setdefault(' '.join(out_map[npa]), []).append(npa)

lines = []
lines.append('// Area code -> the time zone(s) it covers, for texting quiet hours.')
lines.append('// Generated from the North American Numbering Plan Administrator\'s NPA database,')
lines.append(f'// https://reports.nanpa.com/public/npa_report.csv (file date {file_date}), in-service geographic codes only,')
lines.append('// with fixes where the NANPA letter gives the wrong clock: Arizona, Saskatchewan and the Caribbean skip daylight')
lines.append('// saving; 928, 775, 907, 709/879 and 867 cover more than one zone; parts of 306 (Lloydminster, Creighton),')
lines.append('// 334 (Phenix City), 580 (Kenton) and 418 (Lower North Shore, Magdalen Islands) keep a neighbour\'s clock;')
lines.append('// overlays share their parent\'s zones.')
lines.append('// Regenerate with: python tools/area-codes-from-nanpa.py npa_report.csv server/area-codes.js')
lines.append('// A code listed under several zones is only "awake" when it is daytime in all of them.')
lines.append('const BY_ZONE = {')
for zones, codes in groups.items():
    lines.append(f"  '{zones}': '{' '.join(codes)}',")
lines.append('};')
lines.append('')
lines.append('export const AREA_CODE_ZONES = new Map();')
lines.append("for (const [zones, codes] of Object.entries(BY_ZONE)) for (const c of codes.split(' ')) AREA_CODE_ZONES.set(c, zones.split(' '));")
lines.append(f"export const AREA_CODE_SOURCE = 'NANPA NPA database, file date {file_date}';")
open(out, 'w', encoding='utf-8', newline='\n').write('\n'.join(lines) + '\n')
print('codes:', len(out_map), 'groups:', len(groups))
for k in ('212', '808', '602', '928', '306', '709', '850', '915', '867', '787', '876', '809', '671', '684', '670', '907', '986'):
    print(k, out_map.get(k))
