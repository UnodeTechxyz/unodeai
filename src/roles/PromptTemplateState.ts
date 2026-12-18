/*---------------------------------------------------------------------------------------------
 *  UnodeAi - system-prompt template tracking
 *
 *  Role prompts used to be copied into AgentConfig forever. This module makes a default prompt a
 *  live template reference while recording the exact template text whenever a user deliberately
 *  forks it. The fork point gives the UI an honest template-to-template diff without ever diffing
 *  (or overwriting) the user's private customization.
 *--------------------------------------------------------------------------------------------*/

import { createHash } from 'node:crypto';
import { AgentConfig } from '../types';
import { ROLE_TEMPLATES, RoleTemplate } from './RoleConfig';

export type PromptTemplateState =
  | 'template-current'
  | 'custom-current'
  | 'custom-outdated'
  | 'custom-origin-unknown'
  | 'custom-no-template';

export interface PromptTemplateStatus {
  state: PromptTemplateState;
  /** The role template currently shipped for this agent's role, if it has one. */
  currentTemplate?: RoleTemplate;
  /** The default template from which a known customization was forked. */
  templateAtFork?: string;
  /** The exact prompt sent to the backend for this config. */
  effectivePrompt: string;
  /** A non-intrusive update cue should be shown (until this template version is dismissed). */
  showUpdateNotice: boolean;
}

/**
 * Hashes of prior role-template prompts. They let an agent with an explicit persisted template key
 * recognize its own prior default without retaining historic prompt bodies. A hash or role alone is
 * never used to invent provenance for an older agent that has no recorded template key.
 */
export const SHIPPED_TEMPLATE_PROMPT_HASHES: Readonly<Record<string, readonly string[]>> = {
  'product-manager': ['7d4d90191c7e8de182420b0ff6b3b8b354af1efacc70ba0f8d1b7e143e810511', 'f8f93de51e3a776f0798e4e1a93585c60f675efea8233746ace26223e3e0b2cc', '730a9d5e1a0ea8a274ff8855ef181212ddec4e27babfd597e0b04946e460ca5d'],
  architect: ['4f84970acfc5412916bec5f1308f9c5827a2e7246b84617f918fd4b20e50d2ad', 'ab44ed5f6c7400d8bd679567c691f69538c9b0885abc6f73074768fc9969ca40', '5a5c841cb77379ebdc6a3d35e41df07ab64d9eb9aea430163f94ba37143f3f5b'],
  'senior-dev': ['280d3596011017c9e94308ac74123e8f76f2cd3a57be259a9e6917cf8c524b90', '84a68bef8be8230cc0e6e5c68a52e51fbf93a708f09eb81381fd174b51303e04'],
  tester: ['b07c9fdde39378b316956c2c8ffafa8a13b42f4c1d05dbe05e57ad8c849ddbd3', 'eacdf0707c2c15bf65ab962fa9fbc80371929d85b151eb28e89803fdd2751a31'],
  devops: ['402f78d5f208262cbfb3c05233450156224dbcd24d682c8a32c461369aa34cf4', '4c0ef48cf1b8b72b3abf54fa1ca8f382bcfe8346f7b27b17b834f8e7a2dd3991'],
  'tech-writer': ['100d2e0a5b7119520cf181c45fe3cac7565c864d701055287bfea92d80da8cf9', 'c21bf1468557553f07c9a20f208f662a6743d772afd3da9790827c004a41025d', 'c511230723cb6ac2583963a7609310ea94f526c0133390b6b37a404c6cc438bb'],
  pm: [
    '0c1dadbcd779053acfe1fe5fe2e9817c3fca8adfdd324853cdf5f61c5897b8d7',
    '18c48cea3cbd9a3827498073e9b94337aa12b893eeeb76b8a4aaaacc39cc3099',
    '293d90bf637a5e04584239755d1635f009a11e968e7d5e05eb40107b7767ba5a',
    '2d1fa5fb0665e4afaeba04b679f8311286329ba0a1ba55dc0d5225d3e96b4aef',
    '3cb556d8fe5afd5d8bd22d3251aa77ea2efb3b7d0fc670defcfceea95eb09f4c',
    '46dc54dcb44be40e1c86f3fbd8ab4941637cc17d579a30e71d96ed49ae576caa',
    '6109c4e4898b18665fb77fa0d462bc4e801560b69d6f2f5e941e3489b2b52801',
    '66a1257272d8f9c3f1dff5405f9f9b2b96423e83eee4fcef6bbce917b8ba27da',
    'd9f3aa1286bbe8849ce002dbe44e6db394653cf091161622483e162877ca6799',
    '7eae5d8f483ae431b9dc84d4229874fb07542952788d92187013eefc6c3ceb25',
    '89fb6f5f343d47af1b8a19658f10090c95ff2e01a5a65f1f791dabde5ca78992',
    '8f1d22bfba43fb7a8658a85e7d1986ad371f0365fb6c2621227726d6c4b80168',
    '903e3ad4b21a83ffc0a5916df68eb3d8d81a1661a09a90bb7b0cc3b96003f924',
    'c5a65f76c7c6769819da3ed844799f24b104240b98c9a7d08f6398ce8daa6213',
    'cc9031173d95e4accd8c65c4044fff90b474b2a8def8ee834e5c1339e8a3cf80',
    'd851bcb897626cb73954b1d6cc0cf04e3d8a30da558cb55efe093b77a1b01489',
    'e8d216220a697c910d87d705c7ea58a32f2f06f29bddbcda116b67930f254782',
    '01ab9fedbf26ae3e3224e0d49e35e0447e5cc45a345bb08405ca35bad2ad9970',
    'ab17fdb837d1e4973732bdc7899a1557345f82961c18e0b81a3818c5563e7e67',
    '633be1c96fb6501385266c487e281bb5a784d6774e02e02b421e1224cc001c82',
    '1e04f277ac9a926f2132450e54d8cf6a44d053010c6e0485c6dcb1fe95969db7',
    '80c754a0bbae05d98897ed02d9809999d443cdac46f0f2ede00e99bd27c1c5e0',
    '3754dfec7728ad5236240b83559ced568be3bdd2ef5670603cce50b80002ea2a',
  ],
  'business-analyst': ['eeb7e82191da09590894a19b53978adfd2cc9bd8ede941f8136ee580807294bf', '52b65d87559d3b2952cca323a87847318571bf4b2ee255a89e0ba9c2de402dd9'],
  'market-researcher': ['8c8cfbaba5b774be99b4ac078dd8c08f3971c127f2d6db9993fe72397c5bdd1b', 'f1c26daedadcb12c8e68ca3f333d293adbf19d6a485acd97770217d38b2fde68'],
  'financial-analyst': ['4364a887e24402ec612ff083816b0f12d25e49d9e2a44355221b147e50e15811', '600eafeb11f29c87285180cb28da0da33272f439d50007b4a3dee7fb28bcb8b4', '1012361fdf1a14d4a5df96fc699998c405b0bba22a9a54d843fb09eb60cfd889'],
  'strategy-lead': ['c632a7f0b20dfdc3d26066e15c6de0f1c32027173e3d7808243f86ce93ab99da', '6d519d95d1b3d72c927d313ad389a252576cb0a6b17a5cf307cfdc1aba7fb525'],
  'content-strategist': ['db48735f1864a651f7bf2aa013e4b0e8f6bc34a6f4cf934168c98710320f586e', '06760bdac2f94dd72fcde8da1ffc9460ee3aa70d60ab5bce531bd25b3528b5e8'],
  'growth-marketer': ['d22bea26472d564ac17ce8958850a6f4a08af1936cde383423e32b0c03ff5273', '6d225d0511aa7e3b8c709ba47f51c525332377820187f3fd92dbff05f80ae2c0'],
  'seo-analyst': ['3aa84fcf628231fd86692632a7b63ee14a46a8f299372ce21d2e5a8cf78ae658', '9535bce531c07d799b445f3834838382ec561c2f130cf0c0d655906d3e67132a', '00eb4c180501817da18b8d8427f2d7ab50dc750e9fb0b64f23efffa6947877d1'],
  'sales-development-rep': ['4c29f7229e3ee0b7775cd053e58ae1ea86bc94f5c9c46dfb66c770e7ca052493', 'e2b77cc772359c9f34e8913532b96fe4d9f42be35094270584e7fa5624308cdf', 'cb56b29af6a67e5da849bc8a539dd99ec81b74caaed6dbb73be3b5816c53f43b'],
  'account-executive': ['9e9887ae7f278707ae8139ac457a9904a62db6d012ca35ddc4382848ebde2b4c', 'd487c8fffa6bf51c263bbbf9630073a142722eaeb360d68d3df45f045e589c60', '9035100ced98dfa22bc57766648857bdd68591e337e22634863b319fbe00a740'],
  'sales-engineer': ['5e3c5414bfd6149ad73fdff197279b54bbda7bd619982df1ae5e5553af6d2138', 'a7bfd244c73f66ee477e26b28d3d1c77438b137215332cd8583d84d9c489aef0', '1cb0cb7cfd449c947caaec89952c7adc5279b6cf90bcbcc2d55fa1e24cf175fb'],
  'customer-success-manager': ['6446d08f77d393200d7bba1d937a198db12d9fa713f674489e42ff5533047804', 'd10bfa8db99af2a671cabff86f76f80e284470195c9a9a4d076d8447f5f0bac4', '96efb91b62fcee424b5c6bfc6faf3a37942ab68927562355145fe1e26cad8fce'],
  security: ['0baf0ad8fda071eee063ec0a5f3b8673f1e7f7d3d31fe4bd1a08abc10521384d', 'bfa57db1c3d0150074220ab7d1e885ce5d131fda5fdc55b900b7abeee9526b8f', '8fe24d452d214936940a912d71e35d3356a3bb8ab354a357894c34de20ac9017'],
  'data-engineer': ['879fdb11c6a3ee783a4b6dbd8a22225ac530206d25bd584f85c367f9a2ff5b1a', 'cb3de15cb963872def792eb9f04cf70e4b40f26df89cb8437ce0ea6a7094dd5f'],
  reviewer: ['4317fbaaeef2bbb2dda2e1a3fde378f90e6bde8e8157ffc458ae6e9a631f8b85', '53cf3d172839a525c1753421cd84082ba8d7cebe2a4ac415e087a86fbcba077d', 'c03219545bbcc31681c668251ef2f2b9bf3c1941de1c3d0fc884d0e23176dd40'],
  solo: ['d1cc9ec68adccbbce05445b4c2006a87297ec94c3b1d9b0d60f8f9ef3902f7d9', '3b9aa051b0bb4d33fba9e18d64e8194ce96b92abc5446597b0739bb8e84a2fe1'],
  'ux-researcher': ['2964930ed00c586ef538f1a6c795a609b86d8370a2b8495ed35fcd00a4d60ace', '1c8eae649ba7eb79c66b10e409651195f89de60b4d3262056bd4236f7dda2b80'],
  'product-designer': ['8ffe3c53f202a31f8d8a7447b0d8e308a03d1841af68e8a6de4d7a48c7f77b99', 'fbddedaa9c853849859769d6b892fb0204ed5e8ada321c74216b32fc04732c59', '77014030bed09de1e4d23cfca3a040af83a50a189930773b4e3c4b8fe9872926', '01b3a2e18b6817853d35e4883411235b2f706a59c1e7a3a7d0a463282efaa34f'],
  'product-analyst': ['722a014eae3dd953ac17c3f1b0cfb01ee51662b02951e4f34a921cc784bf5cfb', 'd3f4183bc4bb82248d17dd3b9d4b6c72771a4c9feabfe1520f545f25f47adb66', '279bfcd619ab3c087cc606632b96e6977bd9e882846493e558f7720397f0cdec'],
  'frontend-engineer': ['22baa44e5b08eeb29d3a4c270a2059e85b86441a5e32ef6f0d581cb985fd73f8', '1b7018379ce9e3c9677a2e03184de568f4d9ccd2ca6a4c9859f52b56d811c889', '3dbc5b7144b6249d73c58e5eab6c70defacbda34a4f4ccd55ff7427292f36ee5'],
  'backend-api-engineer': ['243799145620aec20ec04ee62f3ff9bcab6dc7efb708f92f3a4c8ed328829d6a', '95b7fda170580d849fb96681e5cd05acbddb4af0fb9a7a9b6357986e9171b3e7'],
  'mobile-engineer': ['17961e905d489daadb5c61a3ddfbf57b414a932b87e66d00c84871287b5e3b3e', '6a83b150509ca6b0f76cacd23c0731be5877cb7fadedbacea3ff69db6f2b2b75'],
  sre: ['82ad80f4a37b4ea535c23560d305b70c485b669a58f53838e090bf5c14c65dee', '7c168bd74a483100c2db1688e903b2c381393fb32c18d33204217f58ffd6adbc'],
  'performance-engineer': ['ce58bca722f798b0f758f495451e365b061da883e060757dbb9a892f84c70f5f', '439b75f921a600fa722373e105e728c55d6e8482b1321e2b849a138dc40eec58'],
  'application-security-engineer': ['7d1837787d4cba02a16b028d84169ea028e3f27abd35dcc1fcb7d0d7bc458b72', '949ee90720ae2ae284d282df335a3445190082662b6406d0455cd682f9e2509d', '0df63614e9b7f1a4603962b15a00beda1bcf4ca7bbf8d70ee965ee2dc514280d'],
  'cloud-security-engineer': ['66a25b2b424edb6e5038cbe67d65c51b9e77627b180e4275a5398c93b1e6d180', 'e14ef009bd45c50d5331bdfb0eb964965dbd105939766302b93706d613a763f6', '2dff7722ec10e2ec30d3f406b8c65d6df5ae998715802ad15a7a797dae7721f6'],
  'privacy-data-protection-officer': ['c28b7fc3879c325588c570ec091299746b6708752e86c4caf634bf740702d284', 'e93d1651b2cb6b1b5aecc66bc4877eadfc88c5c3e96a0b40675aac08a1407a76', 'df634ae9f00ba3bace2fe5448ceec70fc2fb0bf9e0b549943dc5c1280d24ddfa', '61ae70e26649ab1e69d33d7a0e8497a3a434345ca5752a064f7411f00060a4a7'],
  'contract-analyst': ['ec79675f07c46dd6884c542129cb7f1f8c6bcf12c315afc9007f3174e3d2aa09', 'dbffc07a8380b36496abb7a6172995a5efa1b394dbf754ddc030bc47b551c2a9', 'd37284b59626af1deb9f0c9996f31e1f7c19d7f56bcf5138030c5baad2999d49'],
  'grc-analyst': ['1d64ec9541283c1a91ddafac47ce20d355c030f75cbb7d5972fc0dfd25043b30', '63bae967a2446eddcde0fa1803e33ed18256f4b1467b74bc65b1433bebc203ba', '87bbc431d2390a2514b46c691e325ea34c0ae05a9afa351b58e01fc968783f25', '5f46093dac639a438246e9878d453d3522309b6d718953f2011ad0876598e4ad'],
  'data-analyst': ['6d7542b4cbc42cbdac55ad1aa2feafb4211fef174eca5c816d6657d5ee7e2411', 'c7986f3551cc4dcf057d868f10e3702db3f53d7aca8318a2fc93999cff2b1540', '74d6fefad247000f2d376573d6745a20e69ff43ffef16c21cd0f193f5583776e'],
  'ai-ml-engineer': ['587accd64b0aa10113ffffcda2f58519b123aadd5728cc51b4a95badce01728b', '2c605e71d6be89992dbad335089b26f71a95baad4e480dbdb27a1f40d05efb28'],
  'knowledge-manager': ['75976cebe7b4b7b3ecf58c002aea06be2bef144ce5bdec2c73e3c914d45e7922', 'a2dbaf95a5d6bae726d101e79a148c507bd09bb659022a5b059be1273eecc147', '0d3e84a7efa0af31ea4da065a97764f2d570d99b8e750a77e09df453c8d70a2b'],
  'customer-support-agent': ['109e04275a1d1bb0d3bcbb06968e63b7138026d61f9c47f6cf60b6f42a412d7a', '87837208723be92458a7d5e1f2903ac909a75773713b120c85b889c8eaf43e2d'],
  'technical-support-engineer': ['050727897bc425b9c0aa3574a7ac89544fcaa2040452b4a3d86632cef872776c', 'a777914cde745a4ac69098ecb3984bfe111aac357b30dba8a8133a237a3ee37b'],
  'support-operations-analyst': ['b97a26b79c6a621ed43b77fece6b77479a0fa9494d2bd4a75be1d32d5e7d340e', 'e7bacc1c3c8683de7071c04d81efb4476c2a38d3402e6cfcd6b2fbebd42f7db4', 'dd87661adf9ffcc3bb61d31028b5bf8d2dc50afc0c23cd69d97a9c8169194de9'],
  'conversation-designer': ['a42f0c3c1a7bbeccf722b9a43488eda87d13c74e571b8c8c06166d805524d1f6', '6019cd74daba4af3f457f996e92cd0eb37380e989171aadf2595e4d7246e1d59'],
  'brand-strategist': ['75070cc3974ee854da7bab432f622380e7a0bc81c82038f4d5ee6643ac5e230f', 'ecfc97940136528d73b4228913efc9e15dd33f6667a82304ae484740440881a3'],
  'lifecycle-crm-marketer': ['60a66edef5dd6b5bd513ebae7cc9076e5e540b8177399c1719d747a0dbd6f5ec', '8bffa7d6389393803a2f8921f90c4b01264fc9363d17f9661a0b8ab2c735b055'],
  'revenue-operations-analyst': ['259a10f30ea528d683a4703a3bed3a427fccecb8c381ac58770fd6103e829fc3', '902f61319a62f98c0f2db631f29124959d1ad9d40735e790e76e3203f56c0642', '00d5a72f64fe7ef05288f36ed9f359d14342ef85d98892af29951a3352bf7943'],
  'partner-channel-manager': ['9f5e18f33a87ba6b3a7e9c8ce0e5f5e1fd58b25bd0d9cab6664c89b5c5aac9b3', 'f712f79aabc67b79422e615eab00aeba39e54c611f9e562936a94d2d76d9b130'],
  'workflow-automation-specialist': ['a50e5693c8bd9efba0fd265def948f8f9c133a068d88b3e406e0e64db4b75ea9', '55902616d3424d4c96f9784bbca60ec0f5101aac4bca10dbbbe1a3466babc8c7'],
  'fpa-analyst': ['6f9c7ca044a9add41a0feb4d8b9755587e65eaaf17622f092be22f8293cc3ea5', 'f737f4caa80e4d9894a8724054c414ea5ee2f23b13653be245b4409ff4b7dafd', 'c09dcbf03397d1231c41fa67ad32497cb83d03bd6ca1c681934ee67800032c04'],
  'procurement-analyst': ['dc0d3d2d3fb60351d25c1761ddccc49382c1be792df7ab4cf02e9331c7b6c1d1', '3df30138f9638597092c1b9664e83bcd9a59b6de3ec35db69b91dee6e0be4549'],
  // v0.9.102: new in this version (the Hardware Procurement team).
  'hardware-technical-analyst': ['08293929495db4f773534244f3c10417862dda1d63b3fc60cedd00cefd8629eb'],
  // v0.9.106: new in this version (the member of the starter team who does the work).
  'generalist': ['d8103f762c042b3d212758a3d400ce9e9ed04274bf9c4b66c1584e49009efc64'],
  'program-manager': ['9e388944eee636d4ae11445364620473e1de42074404ce58546a4fba8e1a0e87', '4cc3e73eab36fc390c0f2b85829d1646625799992d856df608bfb413b39ebf88'],
  'developer-advocate': ['1b43e2612564959d9386454b918465020bb9409ce6fd90b1af2b460355270b23', 'ce45202823f188bab19e69a333359481440369bbb365eeb2627f861312298c81', 'd728f2bb6adaaa61d93d35aeddcc58b5c4aa95a73fbe9f1d451c9b230fb6456a'],
  'localization-i18n-specialist': ['9689fe3861e0ff22efe12d5d042f50313393cc80f3c0b31b8002abfe2b6a00c7', 'f24ca3d2cbafedd1bc6edc4025ebe360b04286613c1ac553138759a05e2f2056', '1f3f9da4102507220cbe9bce7894e6bba6e93bb29eb30af9493e398d99f1d4f4'],
};

export function promptTemplateHash(prompt: string): string {
  return createHash('sha256').update(prompt).digest('hex');
}

/** Resolve identity only from a persisted template key. A role or matching prompt is not provenance. */
export function currentRoleTemplateKey(config: Pick<AgentConfig, 'role' | 'roleTemplateKey'>): string | undefined {
  if (config.roleTemplateKey && ROLE_TEMPLATES[config.roleTemplateKey]) {
    return config.roleTemplateKey;
  }
  return undefined;
}

export function currentRoleTemplate(config: Pick<AgentConfig, 'role' | 'roleTemplateKey'>): RoleTemplate | undefined {
  const key = currentRoleTemplateKey(config);
  return key ? ROLE_TEMPLATES[key] : undefined;
}

/** True only when this text exactly matches the current or a shipped historic prompt for THIS template. */
export function isShippedTemplatePrompt(templateKey: string | undefined, prompt: string): boolean {
  if (!templateKey) {
    return false;
  }
  const current = ROLE_TEMPLATES[templateKey]?.systemPrompt;
  return current === prompt || SHIPPED_TEMPLATE_PROMPT_HASHES[templateKey]?.includes(promptTemplateHash(prompt)) === true;
}

/** Classify a config conservatively. A stale `source: template` is NOT authority to overwrite text. */
function effectiveSource(config: AgentConfig, templateKey: string | undefined): 'template' | 'custom' {
  if (config.systemPromptSource === 'custom') {
    return 'custom';
  }
  // `template` and absent legacy source use the exact same proof: current text or a known shipped hash.
  return isShippedTemplatePrompt(templateKey, config.systemPrompt) ? 'template' : 'custom';
}

export function promptTemplateStatus(config: AgentConfig): PromptTemplateStatus {
  const templateKey = currentRoleTemplateKey(config);
  const currentTemplate = templateKey ? ROLE_TEMPLATES[templateKey] : undefined;
  const source = effectiveSource(config, templateKey);
  if (source === 'template' && currentTemplate) {
    return {
      state: 'template-current',
      currentTemplate,
      effectivePrompt: currentTemplate.systemPrompt,
      showUpdateNotice: false,
    };
  }
  if (!currentTemplate) {
    return {
      state: 'custom-no-template',
      effectivePrompt: config.systemPrompt,
      showUpdateNotice: false,
    };
  }

  const templateAtFork = config.systemPromptTemplateAtFork;
  if (!templateAtFork) {
    const currentHash = promptTemplateHash(currentTemplate.systemPrompt);
    return {
      state: 'custom-origin-unknown',
      currentTemplate,
      effectivePrompt: config.systemPrompt,
      // We cannot prove the old baseline, but users should still get one quiet chance to review
      // the current default. Dismissal remains version-scoped just like a known fork.
      showUpdateNotice: config.systemPromptDismissedTemplateHash !== currentHash,
    };
  }
  if (templateAtFork === currentTemplate.systemPrompt) {
    return {
      state: 'custom-current',
      currentTemplate,
      templateAtFork,
      effectivePrompt: config.systemPrompt,
      showUpdateNotice: false,
    };
  }
  const currentHash = promptTemplateHash(currentTemplate.systemPrompt);
  return {
    state: 'custom-outdated',
    currentTemplate,
    templateAtFork,
    effectivePrompt: config.systemPrompt,
    showUpdateNotice: config.systemPromptDismissedTemplateHash !== currentHash,
  };
}

/**
 * Safely annotate persisted configs. Only an exact match for an explicitly recorded template key
 * becomes template-managed; older agents with no key remain untouched and origin-unknown.
 */
export function migratePromptTemplateSource(config: AgentConfig): boolean {
  const before = JSON.stringify({
    templateKey: config.roleTemplateKey,
    source: config.systemPromptSource,
    prompt: config.systemPrompt,
    fork: config.systemPromptTemplateAtFork,
    dismissed: config.systemPromptDismissedTemplateHash,
  });
  const templateKey = currentRoleTemplateKey(config);
  const template = templateKey ? ROLE_TEMPLATES[templateKey] : undefined;
  const source = effectiveSource(config, templateKey);
  config.systemPromptSource = source;
  if (source === 'template' && template) {
    config.systemPrompt = template.systemPrompt;
    delete config.systemPromptTemplateAtFork;
    delete config.systemPromptDismissedTemplateHash;
  }
  return before !== JSON.stringify({
    templateKey: config.roleTemplateKey,
    source: config.systemPromptSource,
    prompt: config.systemPrompt,
    fork: config.systemPromptTemplateAtFork,
    dismissed: config.systemPromptDismissedTemplateHash,
  });
}

/** Resolve the prompt on every session start; playbooks and runtime blocks are applied elsewhere. */
export function resolveRuntimeSystemPrompt(config: AgentConfig): string {
  return promptTemplateStatus(config).effectivePrompt;
}

/** Record an explicit Agent Builder edit without ever replacing the user's typed prompt. */
export function recordSystemPromptSave(config: AgentConfig, nextPrompt: string): void {
  // Agent Builder saves all fields together. A model/checkbox-only save must never revoke the
  // only retained copy of a prompt replaced by an explicit Reset-to-template action.
  if (nextPrompt === config.systemPrompt) {
    return;
  }
  const before = promptTemplateStatus(config);
  const template = currentRoleTemplate(config);
  config.systemPrompt = nextPrompt;
  delete config.systemPromptUndo;
  if (template && nextPrompt === template.systemPrompt) {
    config.systemPromptSource = 'template';
    delete config.systemPromptTemplateAtFork;
    delete config.systemPromptDismissedTemplateHash;
    return;
  }
  config.systemPromptSource = 'custom';
  // A template-managed agent has a precise current fork point. For a legacy customization whose
  // origin is unknown, retain that honesty rather than inventing a baseline it never used.
  if (before.state === 'template-current' && template) {
    config.systemPromptTemplateAtFork = template.systemPrompt;
  }
  delete config.systemPromptDismissedTemplateHash;
}

/**
 * Save an agent the user explicitly gave the "Custom role".
 *
 * Custom is an ownership claim, and it must survive a round trip. Clear any prior explicit template identity
 * so an agent deliberately made Custom cannot reopen as a shipped role merely because its instructions still
 * happen to equal that template's text.
 */
export function recordCustomRoleSave(config: AgentConfig, nextPrompt: string): void {
  recordSystemPromptSave(config, nextPrompt);
  config.systemPromptSource = 'custom';
  delete config.roleTemplateKey;
  delete config.systemPromptTemplateAtFork;
  delete config.systemPromptDismissedTemplateHash;
}

/**
 * Retain instructions that a role switch replaced, so they stay recoverable after the panel closes.
 *
 * The Agent Builder holds the replaced text in webview memory and offers it back in-panel. That copy dies
 * with the panel, so a user who switched role and saved without restoring lost their text permanently — and
 * for a NEW agent it was the only copy that ever existed. Deliberately independent of whether the agent
 * already existed, of the role picked, and of whether the template key changed: the red line is that the
 * user's prompt is never unrecoverable.
 *
 * Call AFTER `recordSystemPromptSave`, which clears the undo record whenever the prompt actually changed.
 */
export function retainReplacedPrompt(
  config: AgentConfig,
  replaced: string | undefined,
  prior: { templateAtFork?: string; dismissedTemplateHash?: string } = {}
): boolean {
  if (!replaced || !replaced.trim() || replaced === config.systemPrompt) {
    return false;
  }
  config.systemPromptUndo = {
    prompt: replaced,
    templateAtFork: prior.templateAtFork,
    dismissedTemplateHash: prior.dismissedTemplateHash,
  };
  return true;
}

/** Explicit, confirm-before-call choice: replace a prompt with the current default and retain undo data. */
export function adoptCurrentPromptTemplate(config: AgentConfig): boolean {
  const status = promptTemplateStatus(config);
  if (!status.currentTemplate || status.state === 'template-current') {
    return false;
  }
  config.systemPromptUndo = {
    prompt: config.systemPrompt,
    templateAtFork: config.systemPromptTemplateAtFork,
    dismissedTemplateHash: config.systemPromptDismissedTemplateHash,
  };
  config.systemPrompt = status.currentTemplate.systemPrompt;
  config.systemPromptSource = 'template';
  delete config.systemPromptTemplateAtFork;
  delete config.systemPromptDismissedTemplateHash;
  return true;
}

/** Restore the exact user prompt replaced by the most recent explicit adopt action. */
export function undoAdoptCurrentPromptTemplate(config: AgentConfig): boolean {
  const undo = config.systemPromptUndo;
  if (!undo) {
    return false;
  }
  config.systemPrompt = undo.prompt;
  config.systemPromptSource = 'custom';
  if (undo.templateAtFork) {
    config.systemPromptTemplateAtFork = undo.templateAtFork;
  } else {
    delete config.systemPromptTemplateAtFork;
  }
  if (undo.dismissedTemplateHash) {
    config.systemPromptDismissedTemplateHash = undo.dismissedTemplateHash;
  } else {
    delete config.systemPromptDismissedTemplateHash;
  }
  delete config.systemPromptUndo;
  return true;
}

/** Silence the current template version only; a new template hash intentionally reopens the notice. */
export function dismissPromptTemplateUpdate(config: AgentConfig): boolean {
  const status = promptTemplateStatus(config);
  if ((status.state !== 'custom-outdated' && status.state !== 'custom-origin-unknown') || !status.currentTemplate) {
    return false;
  }
  config.systemPromptDismissedTemplateHash = promptTemplateHash(status.currentTemplate.systemPrompt);
  return true;
}

/** A small, readable template-to-template diff. Never includes the user's customized prompt. */
export function templatePromptDiff(previous: string, current: string): string {
  const oldLines = previous.split('\n');
  const newLines = current.split('\n');
  const table = Array.from({ length: oldLines.length + 1 }, () => Array<number>(newLines.length + 1).fill(0));
  for (let i = oldLines.length - 1; i >= 0; i--) {
    for (let j = newLines.length - 1; j >= 0; j--) {
      table[i][j] = oldLines[i] === newLines[j]
        ? table[i + 1][j + 1] + 1
        : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  const lines = ['--- Default guidance when you customized', '+++ Current default guidance'];
  let i = 0;
  let j = 0;
  while (i < oldLines.length || j < newLines.length) {
    if (i < oldLines.length && j < newLines.length && oldLines[i] === newLines[j]) {
      lines.push(` ${oldLines[i++]}`);
      j++;
    } else if (j < newLines.length && (i === oldLines.length || table[i][j + 1] >= table[i + 1][j])) {
      lines.push(`+${newLines[j++]}`);
    } else {
      lines.push(`-${oldLines[i++]}`);
    }
  }
  return lines.join('\n');
}
