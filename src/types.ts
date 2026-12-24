// Geni API type definitions

export type GeniDateRange = "before" | "after" | "between";

export interface GeniDate {
  year?: number;
  month?: number;
  day?: number;
  circa?: boolean;
  range?: GeniDateRange;
  end_year?: number;
  end_month?: number;
  end_day?: number;
  end_circa?: boolean;
}

export interface GeniLocation {
  city?: string;
  county?: string;
  state?: string;
  country?: string;
  country_code?: string;
  latitude?: number;
  longitude?: number;
  lat?: number;
  lng?: number;
  place_name?: string;
  street_address1?: string;
  street_address2?: string;
  street_address3?: string;
}

export interface GeniEvent {
  date?: GeniDate;
  location?: GeniLocation;
  name?: string;
  description?: string;
}

export interface GeniProfile {
  id: string;
  guid?: string;
  name?: string;
  first_name?: string;
  middle_name?: string;
  last_name?: string;
  maiden_name?: string;
  suffix?: string;
  title?: string;
  display_name?: string;
  nicknames?: string[] | string;
  gender?: "male" | "female" | "unknown";
  is_alive?: boolean;
  public?: boolean;
  big_tree?: boolean;
  claimed?: boolean;
  locked?: boolean;
  master_profile?: boolean;
  merge_pending?: boolean;
  merged_into?: string;
  occupation?: string;
  cause_of_death?: string;
  url?: string;
  profile_url?: string;
  photo_urls?: {
    thumb?: string;
    medium?: string;
    large?: string;
  };
  birth?: GeniEvent;
  baptism?: GeniEvent;
  death?: GeniEvent;
  burial?: GeniEvent;
  current_residence?: GeniLocation;
  about_me?: string;
  unions?: string[];
  nationalities?: string[];
  names?: Record<string, Record<string, string>>;
  created_at?: string;
  updated_at?: string;
  manager?: { id: string; name: string };
  managers?: string[];
}

export interface GeniProfileUpdatePayload {
  first_name?: string;
  middle_name?: string;
  last_name?: string;
  maiden_name?: string;
  display_name?: string;
  suffix?: string;
  title?: string;
  nicknames?: string[] | string;
  gender?: "male" | "female" | "unknown";
  is_alive?: boolean;
  public?: boolean;
  occupation?: string;
  cause_of_death?: string;
  about_me?: string;
  birth?: GeniEvent;
  baptism?: GeniEvent;
  death?: GeniEvent;
  burial?: GeniEvent;
  nationalities?: string[];
  names?: Record<string, Record<string, string>>;
  marriage?: GeniEvent;
  divorce?: GeniEvent;
  relationship_modifier?: "adopt" | "foster";
}

export interface GeniUnionUpdatePayload {
  marriage?: GeniEvent;
  divorce?: GeniEvent;
}

export interface GeniDeleteResponse {
  result?: string;
  [key: string]: unknown;
}

export interface GeniFamilyNode {
  id: string;
  name?: string;
  display_name?: string;
  first_name?: string;
  last_name?: string;
  gender?: string;
  birth?: GeniEvent;
  death?: GeniEvent;
  is_alive?: boolean;
  relationship?: string;
  profile_url?: string;
  /** Links back to this profile's unions, keyed by union ID. */
  edges?: Record<string, GeniFamilyEdge>;
}

export interface GeniFamilyEdge {
  rel: string;
  rel_modifier?: string;
  union?: string;
}

export interface GeniUnionNode {
  id: string;
  status?: string;
  marriage?: GeniEvent;
  divorce?: GeniEvent;
  edges?: Record<string, GeniFamilyEdge>;
}

export interface GeniImmediateFamily {
  focus?: GeniFamilyNode;
  nodes: Record<string, GeniFamilyNode | GeniUnionNode>;
  edges?: Record<string, GeniFamilyEdge>;
}

export interface GeniRelationshipPathStep {
  name?: string;
  relation?: string;
  url?: string;
}

export interface GeniRelationshipPathResponse {
  status?: string;
  message?: string;
  relationship?: string;
  relations?: GeniRelationshipPathStep[];
  path?: string[];
  relationships?: GeniRelationshipPathStep[];
  nodes?: Record<string, GeniFamilyNode>;
  [key: string]: unknown;
}

export interface GeniUnion {
  id: string;
  partners?: string[];
  children?: string[];
  adopted_children?: string[];
  foster_children?: string[];
  status?: string;
  marriage?: GeniEvent;
  divorce?: GeniEvent;
}

export interface GeniDocument {
  id: string;
  title?: string;
  description?: string;
  url?: string;
  source_url?: string;
  content_type?: string;
  created_at?: string;
  updated_at?: string;
}

export interface GeniDocumentsResponse {
  results: GeniDocument[];
  page?: number;
  per_page?: number;
  total_count?: number;
  next_page?: string | null;
  prev_page?: string | null;
}

export interface GeniProfilesPageResponse {
  results: GeniProfile[];
  page?: number;
  per_page?: number;
  next_page?: string | null;
  prev_page?: string | null;
}

export interface GeniSearchResult {
  id: string;
  name?: string;
  display_name?: string;
  gender?: string;
  birth?: GeniEvent;
  death?: GeniEvent;
  url?: string;
  is_alive?: boolean;
}

export interface GeniSearchResponse {
  results: GeniSearchResult[];
  total?: number;
  page?: number;
}

export interface GeniMergeCandidate {
  id: string;
  name?: string;
  display_name?: string;
  gender?: string;
  birth?: GeniEvent;
  death?: GeniEvent;
  score?: number;
  url?: string;
}

export interface GeniMergeCandidatesResponse {
  candidates: GeniMergeCandidate[];
}

export interface GeniTokenResponse {
  access_token: string;
  token_type: string;
  expires_in?: number;
  refresh_token?: string;
}

export interface GeniApiError {
  error: string | { type?: string; message?: string };
  message?: string;
  status?: number;
}

export type RelationshipType = "parent" | "child" | "sibling" | "spouse";
