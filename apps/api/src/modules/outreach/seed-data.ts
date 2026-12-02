import type { ProspectSourceKind } from '@aptura/db';
import type { ImportRow } from './identity.js';

/*
 * Made-up sourcing data. Every person is invented; every email is @example.com
 * and every phone number is a 555-01xx fiction number. The designed overlaps
 * exercise each matcher rule, and Daniel Price's two records have different
 * NPIs, so they must never merge.
 */

const FIRST = [
  'Amelia',
  'Bastian',
  'Corin',
  'Delphine',
  'Emrys',
  'Fenna',
  'Gideon',
  'Halina',
  'Isidore',
  'Juno',
  'Kestrel',
  'Liesel',
  'Marek',
  'Noor',
  'Orla',
  'Peregrine',
  'Quinlan',
  'Rosalind',
  'Soren',
  'Tamsin',
  'Ulric',
  'Vesna',
  'Wilhelmina',
  'Xavi',
  'Yara',
  'Zephyr',
  'Anouk',
  'Blythe',
  'Cassius',
  'Dorothea',
];

const LAST = [
  'Quillfeather',
  'Marrowby',
  'Thistlewood',
  'Brightwater',
  'Oakhollow',
  'Pennywhistle',
  'Ravensmere',
  'Copperfield-Vane',
  'Starlingford',
  'Mossbrook',
  'Ashgrove',
  'Fernhallow',
  'Bramblecott',
  'Kettleworth',
  'Wintermantle',
  'Larkspurne',
  'Hollowell',
  'Duskwater',
  'Gildersleeve',
  'Nettlefold',
  'Pemberwick',
  'Silverbirch',
  'Tumbledown',
  'Wickerby',
  'Cloudsley',
  'Emberhill',
  'Foxglover',
  'Glimmerton',
  'Harrowgate',
  'Inkwell',
  'Juniperton',
  'Kindlewood',
  'Lanternby',
  'Meadowsweet',
  'Northwhistle',
  'Oddbody',
  'Puddingstone',
  'Quarrington',
  'Rookwood',
  'Saltmarsh',
  'Thimbleby',
  'Umberfield',
  'Vellichor',
  'Wobblestone',
  'Yarrowby',
  'Zestwick',
  'Applethwaite',
  'Buttercombe',
  'Cindermoor',
  'Dapplegrey',
  'Elderwick',
  'Frostmantle',
  'Gossamere',
  'Hazelbury',
  'Ivyhurst',
  'Jollimore',
  'Knapweed',
  'Lindenhoff',
  'Mistlethorpe',
  'Nimblewood',
  'Oxleaze',
  'Plumtree',
  'Quibbleton',
  'Rushmoor',
  'Sparrowhawk',
  'Tansyfield',
  'Underhay',
  'Velvetine',
  'Willowmere',
  'Yewbarrow',
];

const EMPLOYERS = [
  'Riverside Oncology Institute',
  'Northgate Medical Centre',
  'Harborview Clinical Research',
  'Lakeshore University Hospital',
  'Meridian Health Partners',
  'Cobalt Bay Legal LLP',
  'Granite Peak Capital',
  'Elmstead Pharma',
  'Silverline Diagnostics',
  'Brookfall Childrens Hospital',
  'Juniper Ridge Cancer Center',
  'Wexmoor Institute of Neurology',
];

const ROLES: { title: string; domains: string[]; clinician: boolean }[] = [
  { title: 'Medical oncologist', domains: ['oncology', 'clinical trials'], clinician: true },
  { title: 'Cardiologist', domains: ['cardiology'], clinician: true },
  { title: 'Biostatistician', domains: ['biostatistics', 'clinical trials'], clinician: false },
  { title: 'Radiologist', domains: ['radiology'], clinician: true },
  { title: 'Neurologist', domains: ['neurology'], clinician: true },
  { title: 'Clinical pharmacologist', domains: ['pharmacology'], clinician: true },
  { title: 'Securities lawyer', domains: ['corporate law', 'securities'], clinician: false },
  { title: 'Health economist', domains: ['health economics'], clinician: false },
  { title: 'Pediatrician', domains: ['pediatrics'], clinician: true },
  {
    title: 'Equity research analyst',
    domains: ['equity research', 'healthcare finance'],
    clinician: false,
  },
];

export interface SeedSource {
  kind: ProspectSourceKind;
  label: string;
  rows: ImportRow[];
}

const slug = (name: string) =>
  name
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^a-z]+/g, '.')
    .replace(/^\.|\.$/g, '');

function generated(index: number): ImportRow {
  const first = FIRST[index % FIRST.length] ?? 'Amelia';
  const last = LAST[index] ?? `Person${index}`;
  const role = ROLES[index % ROLES.length] ?? ROLES[0]!;
  const fullName = `${role.clinician ? 'Dr. ' : ''}${first} ${last}`;
  return {
    sourceKey: `gen-${index}`,
    fullName,
    email: `${slug(`${first} ${last}`)}@example.com`,
    linkedin: index % 3 === 0 ? `${slug(`${first} ${last}`).replace(/\./g, '-')}-${index}` : null,
    npi: role.clinician ? `19${String(index).padStart(8, '0')}` : null,
    employer: EMPLOYERS[(index * 7) % EMPLOYERS.length] ?? null,
    title: role.title,
    domains: role.domains,
  };
}

const row = (key: string, fields: Omit<ImportRow, 'sourceKey'>): ImportRow => ({
  sourceKey: key,
  ...fields,
});

const onc = { title: 'Medical oncologist', domains: ['oncology', 'clinical trials'] };

/** Generated people: 0–29 conference, 30–54 referral, 55–69 publications. */
const base = Array.from({ length: 70 }, (_, index) => generated(index));

export const SEED_SOURCES: readonly SeedSource[] = [
  {
    kind: 'conference_list',
    label: 'Conference speakers 2026',
    rows: [
      ...base.slice(0, 30),
      row('lena', {
        fullName: 'Dr. Lena Ortiz',
        email: 'lena.ortiz@example.com',
        employer: 'Riverside Oncology Institute',
        ...onc,
      }),
      row('robert-chen', {
        fullName: 'Dr. Robert Chen',
        email: 'robert.chen@example.com',
        npi: '1555000101',
        employer: 'Northgate Medical Centre',
        title: 'Cardiologist',
        domains: ['cardiology'],
      }),
      row('jose', {
        fullName: 'Jose Alvarez',
        email: 'jalvarez@example.com',
        employer: 'Juniper Ridge Cancer Center',
        ...onc,
      }),
      row('price-a', {
        fullName: 'Dr. Daniel Price',
        email: 'daniel.price@example.com',
        npi: '1555000201',
        employer: 'Lakeshore University Hospital',
        title: 'Neurologist',
        domains: ['neurology'],
      }),
      row('gonzalez', {
        fullName: 'Maria Gonzalez',
        email: 'maria.gonzalez@example.com',
        employer: 'Harborview Clinical Research',
        title: 'Biostatistician',
        domains: ['biostatistics', 'clinical trials'],
      }),
      row('email-pair', {
        fullName: 'Marisol Quintaberry',
        email: 'marisol.quintaberry@example.com',
        employer: 'Elmstead Pharma',
        title: 'Clinical pharmacologist',
        domains: ['pharmacology'],
      }),
      row('linkedin-pair', {
        fullName: 'Thaddeus Mallowmere',
        email: 'thaddeus@example.com',
        linkedin: 'https://www.linkedin.com/in/thaddeus-mallowmere',
        employer: 'Granite Peak Capital',
        title: 'Equity research analyst',
        domains: ['equity research'],
      }),
      row('orcid-pair', {
        fullName: 'Dr. Ingrid Sorrelhaven',
        email: 'ingrid.sorrelhaven@example.com',
        orcid: '0000-0002-5550-0101',
        employer: 'Wexmoor Institute of Neurology',
        title: 'Neurologist',
        domains: ['neurology'],
      }),
      row('phone-pair', {
        fullName: 'Ottilie Brackenbury',
        email: 'ottilie.b@example.com',
        phone: '+1 (415) 555-0134',
        employer: 'Meridian Health Partners',
        title: 'Health economist',
        domains: ['health economics'],
      }),
      row('three-way', {
        fullName: 'Dr. Percival Windlecombe',
        email: 'percival.windlecombe@example.com',
        employer: 'Silverline Diagnostics',
        title: 'Radiologist',
        domains: ['radiology'],
      }),
    ],
  },
  {
    kind: 'referral',
    label: 'Referral CSV (November)',
    rows: [
      ...base.slice(30, 55),
      row('bob-chen', {
        fullName: 'Bob Chen',
        email: 'bobchen.md@example.com',
        employer: 'Northgate Medical Centre',
        title: 'Cardiologist',
        domains: ['cardiology'],
      }),
      row('gonzalez-ruiz', {
        fullName: 'María González-Ruiz',
        email: 'mgruiz@example.com',
        employer: 'Harborview Clinical Research',
        title: 'Biostatistician',
        domains: ['biostatistics', 'clinical trials'],
      }),
      row('email-pair', {
        fullName: 'Marisol Quintabery',
        email: 'Marisol.Quintaberry@example.com',
        employer: 'Elmstead Pharma',
        title: 'Clinical pharmacologist',
      }),
      row('npi-pair', {
        fullName: 'Dr. Tobias Wrenfield',
        email: 'tobias.wrenfield@example.com',
        npi: '1555000301',
        employer: 'Brookfall Childrens Hospital',
        title: 'Pediatrician',
        domains: ['pediatrics'],
      }),
      row('phone-pair', {
        fullName: 'Tillie Brackenbury',
        email: 'tillie.brackenbury@example.com',
        phone: '415-555-0134',
        employer: 'Meridian Health Partners',
      }),
      row('fernsby', {
        fullName: 'Priya Fernsby',
        email: 'priya.fernsby@example.com',
        employer: 'Granite Peak Capital',
        title: 'Health economist',
        domains: ['health economics'],
      }),
      row('three-way', {
        fullName: 'Percival Windlecombe',
        email: 'percival.windlecombe@example.com',
        linkedin: 'percival-windlecombe',
        employer: 'Silverline Diagnostics',
      }),
      // Already experts in the core seed: the dedup job links them by email.
      row('ines', {
        fullName: 'Ines Castillo',
        email: 'ines.castillo@example.com',
        title: 'Clinical research physician',
        domains: ['clinical trials'],
      }),
      row('jonas', {
        fullName: 'Jonas Weber',
        email: 'jonas.weber@example.com',
        title: 'Biostatistician',
        domains: ['biostatistics'],
      }),
      row('keiko', {
        fullName: 'Keiko Tanaka',
        email: 'keiko.tanaka@example.com',
        title: 'Medical oncologist',
        domains: ['oncology'],
      }),
    ],
  },
  {
    kind: 'publication',
    label: 'Oncology publications scrape',
    rows: [
      ...base.slice(55, 70),
      row('jose', {
        fullName: 'Dr. José Álvarez',
        email: 'jose.alvarez@example.com',
        employer: 'Juniper Ridge Cancer Center',
        ...onc,
      }),
      row('price-b', {
        fullName: 'Daniel Price',
        email: 'dprice.neuro@example.com',
        npi: '1555000202',
        employer: 'Lakeshore University Hospital',
        title: 'Neurologist',
        domains: ['neurology'],
      }),
      row('linkedin-pair', {
        fullName: 'Thad Mallowmere',
        email: 't.mallowmere@example.com',
        linkedin: 'thaddeus-mallowmere',
        employer: 'Granite Peak Capital',
      }),
      row('npi-pair', {
        fullName: 'T. Wrenfield',
        email: 'twrenfield@example.com',
        npi: '1555-000-301',
        employer: 'Brookfall Childrens Hospital',
      }),
      row('orcid-pair', {
        fullName: 'Ingrid Sorrelhaven',
        email: 'isorrelhaven@example.com',
        orcid: 'https://orcid.org/0000-0002-5550-0101',
      }),
      row('fernsby', {
        fullName: 'Priyanka Fernsby',
        email: 'p.fernsby@example.com',
        employer: 'Granite Peak Capital',
        title: 'Health economist',
        domains: ['health economics'],
      }),
      row('three-way', {
        fullName: 'P. Windlecombe',
        email: 'pw@example.com',
        linkedin: 'https://linkedin.com/in/percival-windlecombe',
        title: 'Radiologist',
      }),
    ],
  },
];

/**
 * The "Run sourcing agent" stub: what an agent might return after reading a
 * speaker list. Lena Ortiz again under another email (merges on the fuzzy
 * score), two people we already have (exact email), and new people.
 */
export function agentBatch(run: number): ImportRow[] {
  const fresh = [
    ['Seraphina Larkwhistle', 'Riverside Oncology Institute', 0],
    ['Dr. Barnaby Thornquist', 'Juniper Ridge Cancer Center', 0],
    ['Clementine Ashvale', 'Harborview Clinical Research', 2],
    ['Dr. Fitzgerald Moonbrook', 'Northgate Medical Centre', 1],
    ['Odalys Peppercorn', 'Meridian Health Partners', 7],
    ['Dr. Lucan Featherstonehaugh', 'Wexmoor Institute of Neurology', 4],
    ['Henrietta Gallowglass', 'Cobalt Bay Legal LLP', 6],
    ['Dr. Ambrose Quickthorn', 'Silverline Diagnostics', 3],
    ['Wren Tallowmere', 'Granite Peak Capital', 9],
    ['Dr. Isolde Brightwick', 'Brookfall Childrens Hospital', 8],
    ['Evander Rimewood', 'Elmstead Pharma', 5],
    ['Dr. Marguerite Hollyhock', 'Lakeshore University Hospital', 1],
  ] as const;
  const suffix = run === 1 ? '' : `.run${run}`;
  return [
    row('lena-ortiz', {
      fullName: 'Lena Ortiz, MD',
      email: 'l.ortiz@example.com',
      employer: 'Riverside Oncology Institute',
      ...onc,
    }),
    { ...generated(3), sourceKey: 'known-3', fullName: generated(3).fullName.replace('Dr. ', '') },
    { ...generated(41), sourceKey: 'known-41' },
    ...fresh.map(([fullName, employer, roleIndex], index) => {
      const role = ROLES[roleIndex] ?? ROLES[0]!;
      return row(`fresh-${index}`, {
        fullName,
        email: `${slug(fullName.replace('Dr. ', ''))}${suffix}@example.com`,
        employer,
        title: role.title,
        domains: role.domains,
      });
    }),
  ];
}
