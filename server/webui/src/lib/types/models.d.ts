import type { ApiModelDataEntry, ApiModelDetails } from '$lib/types/api';

export interface ModelModalities {
	/** Absent metadata is unknown, not a negative capability declaration. */
	vision?: boolean;
	audio?: boolean;
	video?: boolean;
}

export interface ModelOption {
	architecture?: ApiModelDataEntry['architecture'];
	id: string;
	name: string;
	model: string;
	contextSize?: number;
	description?: string;
	capabilities: string[];
	modalities?: ModelModalities;
	details?: ApiModelDetails['details'];
	meta?: ApiModelDataEntry['meta'];
	parsedId?: ParsedModelId;
	aliases?: string[];
	tags?: string[];
}

export type ModelReferenceResolution =
	| { status: 'resolved'; model: ModelOption }
	| { status: 'ambiguous'; model: null }
	| { status: 'not-found'; model: null };

export interface ParsedModelId {
	raw: string;
	orgName: string | null;
	modelName: string | null;
	params: string | null;
	activatedParams: string | null;
	quantization: string | null;
	tags: string[];
}

/**
 * Modality capabilities for file validation
 */
export interface ModalityCapabilities {
	hasVision: boolean;
	hasAudio: boolean;
	hasVideo: boolean;
}
