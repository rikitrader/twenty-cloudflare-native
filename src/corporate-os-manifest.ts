export const CORPORATE_OS_MANIFEST_VERSION = 2;

export type CorporateProfile = 'corporate_hq' | 'automation_lab' | 'restricted_corporate' | 'client_workspace';
export type FieldType = 'text'|'number'|'boolean'|'date'|'date_time'|'select'|'multi_select'|'currency'|'address'|'rich_text'|'actor'|'array'|'relation'|'uuid';
export interface FieldDefinition { key:string; label:string; type:FieldType; nullable?:boolean; unique?:boolean; options?:unknown[]; settings?:Record<string,unknown> }
export interface ObjectDefinition { key:string; label:string; pluralLabel:string; fields:FieldDefinition[] }
export interface ModuleDefinition { number:number; key:string; label:string; objects:ObjectDefinition[] }
export interface RoleDefinition { key:string; label:string; description:string; settings:boolean; tools:boolean; assignUsers:boolean; assignAgents:boolean; assignApiKeys:boolean; defaultPermission:'none'|'read'|'manage'; moduleKeys:string[]; confidentialRead:boolean }
export interface AgentDefinition { key:string; name:string; purpose:string; modules:string[]; budget:number; timeoutMs:number; retries:number; concurrency:number; tools:Array<{key:string;permission:'read'|'suggest'|'request_approval'|'execute';objects:string[];approvalRequired:boolean;external:boolean}> }
export interface WorkflowDefinition { key:string; name:string; description:string; modules:string[]; approvalRequired:boolean; steps:Array<Record<string,unknown>> }

const status = (...values:string[]):FieldDefinition => ({key:'status',label:'Status',type:'select',nullable:false,options:values});
const priority:FieldDefinition = {key:'priority',label:'Priority',type:'select',nullable:false,options:['low','normal','high','critical']};
const money:FieldDefinition[] = [
  {key:'amount',label:'Amount',type:'currency',settings:{storage:'decimal_string',maximumScale:6}},
  {key:'currency',label:'Currency',type:'select',options:['USD','EUR','GBP','CAD','MXN','VES','OTHER']},
];
const shared = (statuses:string[]=['draft','active','completed','archived']):FieldDefinition[] => [
  {key:'name',label:'Name',type:'text',nullable:false},
  {key:'stableId',label:'Stable ID',type:'uuid',nullable:false,unique:true},
  {key:'externalSystemId',label:'External system ID',type:'text'},
  status(...statuses), priority,
  {key:'ownerSubject',label:'Owner',type:'actor'},
  {key:'dueAt',label:'Due date',type:'date_time'},
  {key:'legalEntityId',label:'Legal entity',type:'relation',settings:{targetObjectKey:'legal_entity'}},
  {key:'department',label:'Department',type:'text'},
  {key:'customerId',label:'Customer',type:'relation',settings:{targetObjectKey:'company'}},
  {key:'projectId',label:'Project',type:'relation',settings:{targetObjectKey:'delivery_project'}},
  {key:'contractId',label:'Contract',type:'relation',settings:{targetObjectKey:'contract'}},
  {key:'approvalRequestId',label:'Approval request',type:'text'},
  ...money,
  {key:'sourceProvenance',label:'Source provenance',type:'rich_text'},
  {key:'confidentiality',label:'Confidentiality',type:'select',nullable:false,options:['public','internal','confidential','restricted']},
  {key:'syncStatus',label:'Integration sync status',type:'select',nullable:false,options:['not_applicable','pending','synced','stale','error']},
  {key:'lastSuccessfulSyncAt',label:'Last successful sync',type:'date_time'},
  {key:'retentionPolicy',label:'Retention policy',type:'select',options:['standard','legal_hold','seven_years','indefinite','scheduled_deletion']},
];
const obj = (key:string,label:string,pluralLabel:string,statuses?:string[],fields:FieldDefinition[]=[]):ObjectDefinition => ({key,label,pluralLabel,fields:[...shared(statuses),...fields]});

export const CORPORATE_MODULES:ModuleDefinition[] = [
  {number:1,key:'executive_strategy',label:'Executive Office & Strategy',objects:[
    obj('strategy_goal','Goal','Goals',['draft','active','at_risk','achieved','cancelled'],[{key:'targetDate',label:'Target date',type:'date'}]),
    obj('business_kpi','KPI','KPIs',['active','stale','on_track','off_track'],[{key:'formula',label:'Formula',type:'text',nullable:false},{key:'currentValue',label:'Current value',type:'number'},{key:'targetValue',label:'Target value',type:'number'},{key:'reportingPeriod',label:'Reporting period',type:'text'}]),
    obj('initiative','Initiative','Initiatives',['proposed','approved','active','blocked','completed','cancelled']),
    obj('executive_decision','Decision','Decisions',['proposed','approved','rejected','executed'],[{key:'decisionAt',label:'Decision date',type:'date_time'},{key:'rationale',label:'Rationale',type:'rich_text'}]),
  ]},
  {number:2,key:'governance',label:'Corporate Governance & Entity Management',objects:[
    obj('legal_entity','Legal entity','Legal entities',['forming','active','inactive','dissolved'],[{key:'jurisdiction',label:'Jurisdiction',type:'text'},{key:'registrationNumber',label:'Registration number',type:'text',unique:true},{key:'ownershipReferences',label:'Ownership references',type:'array'}]),
    obj('board_meeting','Board meeting','Board meetings',['scheduled','held','minutes_pending','closed'],[{key:'meetingAt',label:'Meeting date',type:'date_time'}]),
    obj('corporate_resolution','Resolution','Resolutions',['draft','approved','rejected','effective','superseded'],[{key:'effectiveAt',label:'Effective date',type:'date'}]),
    obj('filing_obligation','Filing obligation','Filing obligations',['planned','due','filed','overdue','waived'],[{key:'filingAuthority',label:'Filing authority',type:'text'},{key:'evidenceReference',label:'Filing evidence',type:'text'}]),
  ]},
  {number:3,key:'legal_contracts',label:'Legal & Contracts',objects:[
    obj('contract','Contract','Contracts',['request','draft','review','approval','signature','active','expired','terminated'],[{key:'counterpartyId',label:'Counterparty',type:'relation',settings:{targetObjectKey:'company'}},{key:'effectiveAt',label:'Effective date',type:'date'},{key:'renewalAt',label:'Renewal date',type:'date'},{key:'signatureStatus',label:'Signature status',type:'select',options:['not_requested','requested','partially_signed','signed','declined','voided']}]),
    obj('contract_obligation','Contract obligation','Contract obligations',['open','due','satisfied','waived','breached'],[{key:'obligationText',label:'Obligation',type:'rich_text',nullable:false}]),
    obj('legal_matter','Legal matter','Legal matters',['intake','assessment','active','settlement','closed'],[{key:'outsideCounselId',label:'Outside counsel',type:'relation',settings:{targetObjectKey:'company'}}]),
  ]},
  {number:4,key:'compliance_risk',label:'Compliance, Risk & Insurance',objects:[
    obj('compliance_obligation','Compliance obligation','Compliance obligations',['identified','in_progress','compliant','exception','overdue']),
    obj('risk_item','Risk','Risks',['identified','assessed','mitigating','accepted','closed'],[{key:'likelihood',label:'Likelihood',type:'number'},{key:'impact',label:'Impact',type:'number'}]),
    obj('insurance_policy','Insurance policy','Insurance policies',['quote','active','renewal','expired','cancelled'],[{key:'carrierId',label:'Carrier',type:'relation',settings:{targetObjectKey:'company'}},{key:'coverageLimit',label:'Coverage limit',type:'currency'}]),
    obj('business_incident','Incident','Incidents',['reported','triage','investigating','remediating','closed']),
    obj('corrective_action','Corrective action','Corrective actions',['open','in_progress','verified','closed']),
  ]},
  {number:5,key:'accounting_controller',label:'Accounting & Controller',objects:[
    obj('accounting_request','Accounting request','Accounting requests',['submitted','review','waiting_documents','completed','rejected']),
    obj('close_task','Close task','Close tasks',['not_started','in_progress','blocked','review','completed']),
    obj('reconciliation_exception','Reconciliation exception','Reconciliation exceptions',['open','investigating','resolved','written_off']),
  ]},
  {number:6,key:'billing_ar',label:'Billing, Accounts Receivable & Collections',objects:[
    obj('invoice_reference','Invoice reference','Invoice references',['draft','issued','partially_paid','paid','overdue','disputed','void'],[{key:'invoiceNumber',label:'Invoice number',type:'text',unique:true},{key:'balance',label:'Open balance',type:'currency'},{key:'paymentMilestones',label:'Payment milestones',type:'array'}]),
    obj('collection_case','Collection case','Collection cases',['new','contacting','promise_to_pay','disputed','escalated','resolved']),
  ]},
  {number:7,key:'ap_procurement',label:'Accounts Payable & Procurement',objects:[
    obj('vendor','Vendor','Vendors',['prospect','onboarding','approved','suspended','inactive'],[{key:'companyId',label:'Company',type:'relation',settings:{targetObjectKey:'company'}}]),
    obj('purchase_request','Purchase request','Purchase requests',['draft','submitted','approved','rejected','ordered','cancelled'],[{key:'businessJustification',label:'Business justification',type:'rich_text'}]),
    obj('purchase_order','Purchase order','Purchase orders',['draft','issued','partially_received','received','closed','cancelled'],[{key:'poNumber',label:'PO number',type:'text',unique:true}]),
    obj('matching_exception','Matching exception','Matching exceptions',['open','review','approved_exception','resolved']),
  ]},
  {number:8,key:'finance_treasury',label:'Finance, Treasury & Planning',objects:[
    obj('budget','Budget','Budgets',['draft','review','approved','active','closed'],[{key:'fiscalPeriod',label:'Fiscal period',type:'text'}]),
    obj('forecast_version','Forecast version','Forecast versions',['draft','submitted','approved','superseded'],[{key:'assumptions',label:'Assumptions',type:'rich_text'}]),
    obj('cash_projection','Cash projection','Cash projections',['draft','reviewed','published','stale'],[{key:'projectionDate',label:'Projection date',type:'date'}]),
    obj('financing_record','Financing record','Financing records',['prospecting','diligence','approved','funded','repaid','cancelled']),
  ]},
  {number:9,key:'tax',label:'Tax Administration',objects:[
    obj('tax_filing','Tax filing','Tax filings',['planned','preparing','review','approved','filed','accepted','amended'],[{key:'taxAuthority',label:'Tax authority',type:'text'},{key:'taxPeriod',label:'Tax period',type:'text'}]),
    obj('tax_document_request','Tax document request','Tax document requests',['requested','received','validated','missing','closed']),
  ]},
  {number:10,key:'people_hr',label:'People, Recruiting & HR',objects:[
    obj('position','Position','Positions',['planning','approved','open','on_hold','filled','closed']),
    obj('candidate','Candidate','Candidates',['sourced','screen','interview','offer','hired','rejected','withdrawn'],[{key:'personId',label:'Person',type:'relation',settings:{targetObjectKey:'person'}},{key:'positionId',label:'Position',type:'relation',settings:{targetObjectKey:'position'}}]),
    obj('employee_request','Employee request','Employee requests',['draft','submitted','review','approved','rejected','completed']),
    obj('training_item','Training item','Training items',['assigned','in_progress','completed','expired']),
    obj('performance_cycle','Performance cycle','Performance cycles',['planning','active','calibration','completed']),
  ]},
  {number:11,key:'payroll_benefits',label:'Payroll, Benefits & Compensation',objects:[
    obj('timesheet_approval','Timesheet approval','Timesheet approvals',['draft','submitted','approved','rejected','handed_off','reconciled'],[{key:'personId',label:'Person',type:'relation',settings:{targetObjectKey:'person'}},{key:'period',label:'Pay period',type:'text'}]),
    obj('compensation_change','Compensation change','Compensation changes',['draft','submitted','approved','rejected','handed_off','effective'],[{key:'effectiveAt',label:'Effective date',type:'date'}]),
    obj('benefits_request','Benefits request','Benefits requests',['submitted','review','provider_handoff','completed','rejected']),
    obj('payroll_reconciliation','Payroll reconciliation','Payroll reconciliations',['pending','review','exception','reconciled']),
  ]},
  {number:12,key:'marketing_growth',label:'Marketing & Growth',objects:[
    obj('campaign','Campaign','Campaigns',['brief','planned','active','paused','completed'],[{key:'audience',label:'Audience',type:'text'},{key:'channels',label:'Channels',type:'multi_select',options:['email','web','social','paid','event','partner','other']},{key:'spend',label:'Spend',type:'currency'}]),
    obj('marketing_experiment','Experiment','Experiments',['hypothesis','running','analyzing','won','lost','inconclusive']),
    obj('conversion_metric','Conversion metric','Conversion metrics',['active','stale','archived'],[{key:'formula',label:'Formula',type:'text'},{key:'value',label:'Value',type:'number'}]),
  ]},
  {number:13,key:'brand_content',label:'Brand, Content & Communications',objects:[
    obj('content_item','Content item','Content items',['brief','draft','review','approved','scheduled','published','archived'],[{key:'channel',label:'Channel',type:'text'},{key:'body',label:'Content',type:'rich_text'}]),
    obj('brand_asset','Brand asset','Brand assets',['draft','approved','deprecated','archived'],[{key:'fileReference',label:'File reference',type:'text'}]),
    obj('pr_request','PR request','PR requests',['intake','review','approved','scheduled','completed','declined']),
  ]},
  {number:14,key:'sales_revops',label:'Sales & Revenue Operations',objects:[
    obj('sales_quote','Sales quote','Sales quotes',['draft','pricing_review','approved','sent','accepted','declined','expired'],[{key:'opportunityId',label:'Opportunity',type:'relation',settings:{targetObjectKey:'opportunity'}},{key:'validUntil',label:'Valid until',type:'date'}]),
    obj('pricing_approval','Pricing approval','Pricing approvals',['requested','approved','rejected','expired','executed'],[{key:'opportunityId',label:'Opportunity',type:'relation',settings:{targetObjectKey:'opportunity'}},{key:'discountPercent',label:'Discount percent',type:'number'}]),
  ]},
  {number:15,key:'partnerships',label:'Partnerships & Business Development',objects:[
    obj('partner','Partner','Partners',['prospect','diligence','active','paused','terminated'],[{key:'companyId',label:'Company',type:'relation',settings:{targetObjectKey:'company'}}]),
    obj('referral','Referral','Referrals',['received','qualified','accepted','converted','declined']),
    obj('channel_opportunity','Channel opportunity','Channel opportunities',['identified','qualified','proposal','won','lost']),
  ]},
  {number:16,key:'customer_success',label:'Customer Success & Support',objects:[
    obj('customer_onboarding','Customer onboarding','Customer onboardings',['planned','kickoff','implementation','adoption','completed','blocked']),
    obj('support_ticket','Support ticket','Support tickets',['new','triage','in_progress','waiting_customer','escalated','resolved','closed'],[{key:'severity',label:'Severity',type:'select',options:['low','medium','high','critical']},{key:'serviceCommitmentAt',label:'Service commitment',type:'date_time'}]),
    obj('customer_health','Customer health','Customer health records',['healthy','watch','at_risk','critical','stale'],[{key:'score',label:'Health score',type:'number'},{key:'renewalAt',label:'Renewal date',type:'date'}]),
  ]},
  {number:17,key:'operations_delivery',label:'Operations & Project Delivery',objects:[
    obj('delivery_project','Project','Projects',['proposed','planned','active','blocked','completed','cancelled']),
    obj('project_milestone','Milestone','Milestones',['planned','in_progress','blocked','completed','cancelled'],[{key:'dependencyIds',label:'Dependencies',type:'array'}]),
    obj('work_order','Work order','Work orders',['requested','scheduled','in_progress','quality_review','completed','cancelled']),
    obj('quality_check','Quality check','Quality checks',['pending','passed','failed','waived']),
    obj('operating_asset','Asset','Assets',['planned','active','maintenance','retired','lost'],[{key:'serialNumber',label:'Serial number',type:'text'}]),
  ]},
  {number:18,key:'product_engineering_it',label:'Product, Engineering & IT',objects:[
    obj('product_request','Product request','Product requests',['submitted','triage','planned','declined','delivered']),
    obj('roadmap_item','Roadmap item','Roadmap items',['idea','planned','in_progress','released','cancelled']),
    obj('product_bug','Bug','Bugs',['new','triage','in_progress','fixed','verified','closed']),
    obj('product_release','Release','Releases',['planned','testing','approved','released','rolled_back']),
    obj('system_asset','System','Systems',['planning','active','degraded','retiring','retired'],[{key:'externalToolUrl',label:'External tool reference',type:'text'}]),
    obj('access_request','Access request','Access requests',['draft','submitted','approved','provisioning','completed','rejected','revoked']),
  ]},
  {number:19,key:'ai_data_security',label:'AI Operations, Data & Security',objects:[
    obj('ai_agent','AI agent','AI agents',['draft','evaluation','active','paused','retired']),
    obj('ai_prompt_version','Prompt version','Prompt versions',['draft','evaluation','active','archived'],[{key:'version',label:'Version',type:'number',nullable:false},{key:'prompt',label:'Prompt',type:'rich_text',nullable:false}]),
    obj('ai_tool','AI tool','AI tools',['draft','approved','restricted','disabled'],[{key:'permissionScope',label:'Permission scope',type:'array'}]),
    obj('knowledge_source','Knowledge source','Knowledge sources',['proposed','approved','indexing','ready','stale','disabled']),
    obj('ai_evaluation','AI evaluation','AI evaluations',['planned','running','passed','failed']),
    obj('data_quality_issue','Data quality issue','Data quality issues',['open','triage','remediating','verified','closed']),
    obj('security_incident','Security incident','Security incidents',['reported','triage','contained','investigating','recovering','closed']),
  ]},
  {number:20,key:'investors_ma',label:'Investors, Fundraising & M&A',objects:[
    obj('investor_opportunity','Investor opportunity','Investor opportunities',['identified','qualified','engaged','diligence','committed','passed']),
    obj('acquisition_target','Acquisition target','Acquisition targets',['identified','qualified','diligence','negotiation','approved','declined','closed']),
    obj('diligence_item','Diligence item','Diligence items',['requested','received','review','exception','accepted','waived']),
    obj('integration_task','Integration task','Integration tasks',['planned','in_progress','blocked','completed','cancelled']),
  ]},
];

// Automation Lab intentionally has its own metadata model.  It is not a
// second copy of production: every object below represents a test artifact,
// fixture, execution, or failure and can never be mistaken for a real business
// record.
export const AUTOMATION_LAB_MODULE:ModuleDefinition = {
  number:1,
  key:'automation_lab',
  label:'Automation Lab',
  objects:[
    obj('lab_scenario','Lab scenario','Lab scenarios',['draft','ready','running','passed','failed','archived'],[{key:'objective',label:'Objective',type:'rich_text'},{key:'expectedOutcome',label:'Expected outcome',type:'rich_text'}]),
    obj('lab_fixture','Lab fixture','Lab fixtures',['draft','ready','invalid','archived'],[{key:'fixtureType',label:'Fixture type',type:'select',options:['record','webhook','provider_response','permission_context','document']},{key:'payload',label:'Synthetic payload',type:'rich_text'}]),
    obj('lab_execution','Lab execution','Lab executions',['queued','running','waiting','passed','failed','cancelled'],[{key:'scenarioId',label:'Scenario',type:'relation',settings:{targetObjectKey:'lab_scenario'}},{key:'result',label:'Result',type:'rich_text'}]),
    obj('lab_failure','Lab failure','Lab failures',['open','triage','resolved','ignored'],[{key:'executionId',label:'Execution',type:'relation',settings:{targetObjectKey:'lab_execution'}},{key:'errorCode',label:'Error code',type:'text'}]),
    obj('lab_integration_endpoint','Lab integration endpoint','Lab integration endpoints',['disabled','ready','degraded','failed'],[{key:'providerCategory',label:'Provider category',type:'text'},{key:'allowsExternalDelivery',label:'Allows external delivery',type:'boolean',nullable:false}]),
    obj('lab_permission_case','Lab permission case','Lab permission cases',['draft','ready','passed','failed'],[{key:'principalType',label:'Principal type',type:'select',options:['member','agent','api_key']},{key:'expectedDecision',label:'Expected decision',type:'select',options:['allow','deny']}]),
  ],
};

export const CORPORATE_ROLES:RoleDefinition[] = [
  {key:'corporate_admin',label:'Corporate OS Administrator',description:'Configures the operating system without unrestricted provider execution.',settings:true,tools:true,assignUsers:true,assignAgents:false,assignApiKeys:false,defaultPermission:'manage',moduleKeys:CORPORATE_MODULES.map(m=>m.key),confidentialRead:true},
  {key:'executive',label:'Executive',description:'Reads enterprise reporting and decides configured approvals.',settings:false,tools:false,assignUsers:true,assignAgents:false,assignApiKeys:false,defaultPermission:'read',moduleKeys:CORPORATE_MODULES.map(m=>m.key),confidentialRead:true},
  {key:'department_manager',label:'Department Manager',description:'Manages records in explicitly assigned modules.',settings:false,tools:false,assignUsers:true,assignAgents:false,assignApiKeys:false,defaultPermission:'manage',moduleKeys:[],confidentialRead:false},
  {key:'staff',label:'Staff',description:'Works on assigned records without administrative or execution authority.',settings:false,tools:false,assignUsers:true,assignAgents:false,assignApiKeys:false,defaultPermission:'read',moduleKeys:[],confidentialRead:false},
  {key:'external_collaborator',label:'External Collaborator',description:'Restricted, time-bounded collaboration on explicitly granted records.',settings:false,tools:false,assignUsers:true,assignAgents:false,assignApiKeys:false,defaultPermission:'none',moduleKeys:[],confidentialRead:false},
  {key:'ai_agent',label:'AI Agent',description:'Non-human identity limited to explicit tool grants and approval requests.',settings:false,tools:false,assignUsers:false,assignAgents:true,assignApiKeys:false,defaultPermission:'none',moduleKeys:[],confidentialRead:false},
  {key:'integration_service',label:'Integration Service',description:'Non-human API identity limited to mapped adapter records.',settings:false,tools:false,assignUsers:false,assignAgents:false,assignApiKeys:true,defaultPermission:'none',moduleKeys:[],confidentialRead:false},
];

export const CORPORATE_AGENTS:AgentDefinition[] = [
  {key:'executive_assistant',name:'Executive Assistant',purpose:'Prepare sourced briefings, surface exceptions and draft decisions without committing the company.',modules:['executive_strategy','governance','finance_treasury','investors_ma'],budget:200,timeoutMs:30000,retries:2,concurrency:2,tools:[{key:'records.read',permission:'read',objects:['strategy_goal','business_kpi','initiative','executive_decision','board_meeting','budget','forecast_version','investor_opportunity'],approvalRequired:false,external:false},{key:'briefing.suggest',permission:'suggest',objects:['executive_decision'],approvalRequired:false,external:false}]},
  {key:'sales_assistant',name:'Sales Assistant',purpose:'Qualify leads, suggest follow-up and maintain pipeline hygiene.',modules:['sales_revops','partnerships','customer_success'],budget:300,timeoutMs:30000,retries:2,concurrency:3,tools:[{key:'records.read',permission:'read',objects:['person','company','opportunity','sales_quote','partner'],approvalRequired:false,external:false},{key:'followup.suggest',permission:'suggest',objects:['activity','opportunity'],approvalRequired:false,external:false},{key:'message.request',permission:'request_approval',objects:['person','company'],approvalRequired:true,external:true}]},
  {key:'marketing_assistant',name:'Marketing Assistant',purpose:'Draft sourced briefs and content and analyze campaign outcomes.',modules:['marketing_growth','brand_content'],budget:300,timeoutMs:45000,retries:2,concurrency:3,tools:[{key:'records.read',permission:'read',objects:['campaign','marketing_experiment','conversion_metric','content_item','brand_asset'],approvalRequired:false,external:false},{key:'content.suggest',permission:'suggest',objects:['content_item'],approvalRequired:false,external:false},{key:'publish.request',permission:'request_approval',objects:['content_item'],approvalRequired:true,external:true}]},
  {key:'operations_assistant',name:'Operations Assistant',purpose:'Triage work, identify dependencies and propose assignments across delivery and support.',modules:['operations_delivery','customer_success','product_engineering_it','people_hr'],budget:300,timeoutMs:30000,retries:3,concurrency:4,tools:[{key:'records.read',permission:'read',objects:['delivery_project','project_milestone','work_order','support_ticket','access_request'],approvalRequired:false,external:false},{key:'task.suggest',permission:'suggest',objects:['activity'],approvalRequired:false,external:false}]},
  {key:'finance_assistant',name:'Finance Assistant',purpose:'Analyze authorized financial references and prepare exception summaries; never initiate funds movement.',modules:['accounting_controller','billing_ar','ap_procurement','finance_treasury','tax','payroll_benefits'],budget:200,timeoutMs:30000,retries:2,concurrency:2,tools:[{key:'records.read',permission:'read',objects:['accounting_request','invoice_reference','purchase_request','budget','tax_filing','payroll_reconciliation'],approvalRequired:false,external:false},{key:'payment.request',permission:'request_approval',objects:['purchase_order','invoice_reference'],approvalRequired:true,external:true}]},
  {key:'legal_compliance_assistant',name:'Legal & Compliance Assistant',purpose:'Summarize authorized documents, flag obligations and draft review materials; never signs or gives final legal approval.',modules:['governance','legal_contracts','compliance_risk'],budget:200,timeoutMs:45000,retries:2,concurrency:2,tools:[{key:'records.read',permission:'read',objects:['legal_entity','contract','contract_obligation','legal_matter','compliance_obligation','risk_item'],approvalRequired:false,external:false},{key:'legal_draft.suggest',permission:'suggest',objects:['contract','legal_matter'],approvalRequired:false,external:false},{key:'signature.request',permission:'request_approval',objects:['contract'],approvalRequired:true,external:true}]},
];

export const CORPORATE_WORKFLOWS:WorkflowDefinition[] = [
  {key:'lead_intake',name:'Lead intake and qualification',description:'Deduplicate, qualify, assign, and create follow-up.',modules:['sales_revops'],approvalRequired:false,steps:[{id:'qualify',type:'create_task',config:{objectType:'activity',title:'Qualify new lead'}}]},
  {key:'opportunity_won',name:'Won opportunity handoff',description:'Contract, execution approval, project, onboarding and billing request.',modules:['sales_revops','legal_contracts','operations_delivery','customer_success','billing_ar'],approvalRequired:true,steps:[{id:'contract-review',type:'create_task',config:{objectType:'activity',title:'Prepare contract review'}},{id:'project',type:'create_record',config:{objectType:'delivery_project',values:{name:'{{input.projectName}}',status:'planned'}}}]},
  {key:'vendor_onboarding',name:'Vendor onboarding and procurement',description:'Vendor review, purchase approval, order, matching and payment approval.',modules:['ap_procurement','compliance_risk'],approvalRequired:true,steps:[{id:'vendor-review',type:'create_task',config:{objectType:'activity',title:'Review vendor onboarding'}}]},
  {key:'contract_renewal',name:'Contract renewal',description:'Notify, review, decide and refresh obligations.',modules:['legal_contracts'],approvalRequired:true,steps:[{id:'renewal-review',type:'create_task',config:{objectType:'activity',title:'Review contract renewal'}}]},
  {key:'support_resolution',name:'Support classification and resolution',description:'Classify, assign, escalate, resolve and request feedback.',modules:['customer_success'],approvalRequired:false,steps:[{id:'triage',type:'create_task',config:{objectType:'activity',title:'Triage support ticket'}}]},
  {key:'hiring_onboarding',name:'Hiring and onboarding',description:'Hiring request, candidate stages, approved offer, onboarding and access request.',modules:['people_hr','product_engineering_it'],approvalRequired:true,steps:[{id:'hiring-review',type:'create_task',config:{objectType:'activity',title:'Review hiring request'}}]},
  {key:'payroll_handoff',name:'Payroll handoff and reconciliation',description:'Approved time or commission, review, provider handoff and reconciliation.',modules:['payroll_benefits'],approvalRequired:true,steps:[{id:'payroll-review',type:'create_task',config:{objectType:'activity',title:'Review payroll handoff'}}]},
  {key:'marketing_publish',name:'Marketing content lifecycle',description:'Brief, draft, approval, publishing handoff and performance reporting.',modules:['marketing_growth','brand_content'],approvalRequired:true,steps:[{id:'content-draft',type:'create_task',config:{objectType:'activity',title:'Draft campaign content'}}]},
  {key:'financial_close',name:'Financial close',description:'Checklist, missing documents, exception review and management summary.',modules:['accounting_controller','finance_treasury'],approvalRequired:false,steps:[{id:'close-review',type:'create_task',config:{objectType:'activity',title:'Review close exceptions'}}]},
  {key:'risk_incident',name:'Risk and incident remediation',description:'Triage, assign, remediate and collect closure evidence.',modules:['compliance_risk','ai_data_security'],approvalRequired:false,steps:[{id:'incident-triage',type:'create_task',config:{objectType:'activity',title:'Triage risk or incident'}}]},
  {key:'investor_diligence',name:'Investor and acquisition diligence',description:'Qualify, collect diligence, review and track decision.',modules:['investors_ma'],approvalRequired:true,steps:[{id:'diligence-review',type:'create_task',config:{objectType:'activity',title:'Review diligence request'}}]},
  {key:'daily_executive_briefing',name:'Daily executive briefing',description:'Summarize authorized metrics, exceptions and pending approvals.',modules:['executive_strategy'],approvalRequired:false,steps:[{id:'briefing',type:'create_note',config:{objectType:'activity',title:'Daily executive briefing',body:'Generated from authorized Corporate OS metrics.'}}]},
];

export const CORPORATE_INTEGRATIONS = [
  ['accounting','accounting','specialist accounting system','bidirectional','oauth2'],
  ['payments','payments','payment processor','handoff_only','api_key'],
  ['payroll','payroll','payroll provider','handoff_only','oauth2'],
  ['email_calendar','communications','Google or Microsoft','bidirectional','oauth2_pkce'],
  ['document_storage','documents','Cloudflare R2','bidirectional','binding'],
  ['esignature','legal','e-signature provider','bidirectional','oauth2'],
  ['marketing','marketing','marketing automation provider','bidirectional','oauth2'],
  ['support','support','support provider','bidirectional','oauth2'],
  ['development','development','development tool provider','inbound','oauth2'],
] as const;

export const CORPORATE_METRICS = [
  {key:'active_pipeline',label:'Active pipeline',module:'sales_revops',formula:'sum(open opportunity amount)',source:'opportunities',period:'current',currency:'workspace_base',stale:3600},
  {key:'overdue_receivables',label:'Overdue receivables',module:'billing_ar',formula:'sum(balance where status=overdue)',source:'invoice_reference',period:'as_of_now',currency:'per_record',stale:3600},
  {key:'cash_projection',label:'Cash projection',module:'finance_treasury',formula:'latest approved projection amount',source:'cash_projection',period:'forecast',currency:'per_record',stale:86400},
  {key:'open_risks',label:'Open risks',module:'compliance_risk',formula:'count(status not in closed)',source:'risk_item',period:'as_of_now',currency:null,stale:3600},
  {key:'support_sla_risk',label:'Support commitments at risk',module:'customer_success',formula:'count(open ticket where commitment < now)',source:'support_ticket',period:'as_of_now',currency:null,stale:900},
  {key:'pending_approvals',label:'Pending approvals',module:'executive_strategy',formula:'count(status=pending and expires_at>now)',source:'corporate_approval_requests',period:'as_of_now',currency:null,stale:300},
  {key:'ai_usage',label:'AI usage units',module:'ai_data_security',formula:'sum(usage_units)',source:'corporate_agent_executions',period:'calendar_month',currency:null,stale:300},
];

export const ALL_CORPORATE_OBJECTS = CORPORATE_MODULES.flatMap(module => module.objects);

export interface CorporateProfileSchema {
  modules:ModuleDefinition[];
  objects:ObjectDefinition[];
  roles:RoleDefinition[];
  agents:AgentDefinition[];
  workflows:WorkflowDefinition[];
  integrations:ReadonlyArray<(typeof CORPORATE_INTEGRATIONS)[number]>;
  metrics:ReadonlyArray<(typeof CORPORATE_METRICS)[number]>;
}

const PROFILE_MODULE_KEYS:Record<CorporateProfile,readonly string[]> = {
  corporate_hq:['executive_strategy','legal_contracts','compliance_risk','accounting_controller','billing_ar','ap_procurement','finance_treasury','tax','marketing_growth','brand_content','sales_revops','partnerships','customer_success','operations_delivery','product_engineering_it','ai_data_security'],
  automation_lab:['automation_lab','ai_data_security'],
  restricted_corporate:['governance','legal_contracts','compliance_risk','people_hr','payroll_benefits','ai_data_security','investors_ma'],
  client_workspace:['marketing_growth','brand_content','sales_revops','partnerships','customer_success','operations_delivery','product_engineering_it'],
};

const BUILT_IN_OBJECT_KEYS=new Set(['person','company','opportunity','activity']);

function modulesForProfile(profile:CorporateProfile):ModuleDefinition[] {
  const available=[AUTOMATION_LAB_MODULE,...CORPORATE_MODULES];
  const selected=new Set(PROFILE_MODULE_KEYS[profile]);
  const modules=available.filter(module=>selected.has(module.key));
  const objectKeys=new Set([...BUILT_IN_OBJECT_KEYS,...modules.flatMap(module=>module.objects.map(object=>object.key))]);
  return modules.map(module=>({...module,objects:module.objects.map(object=>({...object,fields:object.fields.filter(field=>field.type!=='relation'||typeof field.settings?.targetObjectKey!=='string'||objectKeys.has(String(field.settings.targetObjectKey)))}))}));
}

function agentsForProfile(profile:CorporateProfile,moduleKeys:Set<string>,objectKeys:Set<string>):AgentDefinition[] {
  if(profile==='automation_lab')return CORPORATE_AGENTS.map(agent=>({...agent,modules:['automation_lab','ai_data_security'],tools:agent.tools.map(tool=>({...tool,objects:tool.permission==='read'?['lab_scenario','lab_fixture','lab_execution','lab_failure']:['lab_execution']}))}));
  return CORPORATE_AGENTS.filter(agent=>agent.modules.some(module=>moduleKeys.has(module))).map(agent=>({...agent,modules:agent.modules.filter(module=>moduleKeys.has(module)),tools:agent.tools.map(tool=>({...tool,objects:tool.objects.filter(object=>objectKeys.has(object))})).filter(tool=>tool.objects.length>0)}));
}

function workflowsForProfile(profile:CorporateProfile,moduleKeys:Set<string>):WorkflowDefinition[] {
  if(profile==='automation_lab')return CORPORATE_WORKFLOWS.map(workflow=>({...workflow,modules:['automation_lab'],steps:workflow.steps.map(step=>{
    const config={...(step.config as Record<string,unknown>|undefined)};
    if(step.type==='create_record'){config.objectType='lab_execution';config.values={name:`LAB ${workflow.name}`,status:'queued',priority:'normal',confidentiality:'internal',syncStatus:'not_applicable'};}
    return{...step,config};
  })}));
  return CORPORATE_WORKFLOWS.filter(workflow=>workflow.modules.every(module=>moduleKeys.has(module)));
}

export function profileSchema(profile:CorporateProfile):CorporateProfileSchema {
  const modules=modulesForProfile(profile);
  const objects=modules.flatMap(module=>module.objects);
  const moduleKeys=new Set(modules.map(module=>module.key));
  const objectKeys=new Set([...BUILT_IN_OBJECT_KEYS,...objects.map(object=>object.key)]);
  const roles=CORPORATE_ROLES.map(role=>({...role,moduleKeys:role.moduleKeys.filter(module=>moduleKeys.has(module))}));
  const integrationKeys:Record<CorporateProfile,Set<string>>={
    corporate_hq:new Set(['accounting','payments','email_calendar','document_storage','esignature','marketing','support','development']),
    automation_lab:new Set(CORPORATE_INTEGRATIONS.map(([key])=>key)),
    restricted_corporate:new Set(['payroll','email_calendar','document_storage','esignature']),
    client_workspace:new Set(['email_calendar','document_storage','marketing','support','development']),
  };
  return{
    modules,objects,roles,
    agents:agentsForProfile(profile,moduleKeys,objectKeys),
    workflows:workflowsForProfile(profile,moduleKeys),
    integrations:CORPORATE_INTEGRATIONS.filter(([key])=>integrationKeys[profile].has(key)),
    metrics:CORPORATE_METRICS.filter(metric=>moduleKeys.has(metric.module)),
  };
}

export function profilePolicy(profile:CorporateProfile):{labOnly:boolean;externalActions:boolean;syntheticData:boolean} {
  if (profile === 'automation_lab') return {labOnly:true,externalActions:false,syntheticData:true};
  return {labOnly:false,externalActions:false,syntheticData:false};
}
