export type PlatformId = 'goszakupki' | 'icetrade' | 'gias' | 'ahstep';

export interface TenderColumn {
  label: string;
  value: string;
  href?: string;
}

export interface TenderSummary {
  index: number;
  id: string;
  number: string;
  title: string;
  url: string;
  customer: string;
  type: string;
  status: string;
  price: string;
  deadline: string;
  columns: TenderColumn[];
}

export interface TenderDetailField {
  label: string;
  value: string;
}

export interface TenderLot {
  columns: string[];
}

export interface TenderDocument {
  title: string;
  url: string;
}

export interface TenderDetail {
  platform: PlatformId;
  url: string;
  title: string;
  subtitle?: string;
  fields: TenderDetailField[];
  lotsHeaders: string[];
  lots: TenderLot[];
  documents: TenderDocument[];
  fetchedAt: string;
}

export interface TenderSearchParams {
  num?: string;
  iceGiasNum?: string;
  text?: string;
  unp?: string;
  customer_text?: string;
  unpParticipant?: string;
  participant_text?: string;
  price_from?: string;
  price_to?: string;
  created_from?: string;
  created_to?: string;
  request_end_from?: string;
  request_end_to?: string;
  auction_date_from?: string;
  auction_date_to?: string;
  industry?: string;
  type?: string;
  status?: string;
  region?: string;
  appeal?: string;
  funds?: string;
  okrb?: string;
  period?: string;
}

export interface TendersDebugInfo {
  pageTitle: string;
  heading: string;
  finalUrl: string;
  tablesCount: number;
  rowsCount: number;
  dataKeyCount: number;
  viewLinksCount: number;
  sampleLinks: string[];
  textSnippet: string;
}

export interface TendersResponse {
  platform: PlatformId;
  items: TenderSummary[];
  requestUrl: string;
  totalHint: string;
  fetchedAt: string;
  debugInfo?: TendersDebugInfo;
}
