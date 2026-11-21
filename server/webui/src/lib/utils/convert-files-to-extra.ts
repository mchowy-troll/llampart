import { convertPDFToImage, convertPDFToText } from './pdf-processing';
import { isSvgMimeType, svgBase64UrlToPngDataURL } from './svg-to-png';
import { isWebpMimeType, webpBase64UrlToPngDataURL } from './webp-to-png';
import { FileTypeCategory, AttachmentType, SpecialFileType, MimeTypeVideo } from '$lib/enums';
import { config, settingsStore } from '$lib/stores/settings.svelte';
import { modelsStore } from '$lib/stores/models.svelte';
import { getFileTypeCategory, getFileTypeCategoryByExtension } from './file-type';
import { readFileAsText, isLikelyTextFile } from './text-files';
import { toast } from 'svelte-sonner';
import { t } from '$lib/i18n';
import { formatPluralizedTranslation } from '$lib/i18n/plural';
import type {
	FileProcessingResult,
	ChatUploadedFile,
	DatabaseMessageExtra,
	DatabaseMessageExtraTextFile
} from '$lib/types';

function readFileAsBase64(file: File): Promise<string> {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();

		reader.onload = () => {
			// Extract base64 data without the data URL prefix
			const dataUrl = reader.result as string;
			const base64 = dataUrl.split(',')[1];
			resolve(base64);
		};

		reader.onerror = () => reject(reader.error);

		reader.readAsDataURL(file);
	});
}

function getUploadedFileCategory(file: ChatUploadedFile): FileTypeCategory | null {
	return getFileTypeCategory(file.type) || getFileTypeCategoryByExtension(file.name);
}

function getVideoMimeType(file: ChatUploadedFile): string {
	if (file.type) return file.type;

	return file.name.toLowerCase().endsWith('.ogg') ? MimeTypeVideo.OGG : MimeTypeVideo.MP4;
}

export async function parseFilesToMessageExtras(
	files: ChatUploadedFile[],
	activeModelId?: string
): Promise<FileProcessingResult> {
	const extras: DatabaseMessageExtra[] = [];
	const emptyFiles: string[] = [];
	const failedFiles: string[] = [];

	for (const file of files) {
		if (file.isLoading || file.loadError) {
			failedFiles.push(file.name);
			continue;
		}
		const extraCount = extras.length;
		const emptyCount = emptyFiles.length;
		const category = getUploadedFileCategory(file);
		if (file.type === SpecialFileType.MCP_PROMPT && file.mcpPrompt) {
			extras.push({
				type: AttachmentType.MCP_PROMPT,
				name: file.name,
				serverName: file.mcpPrompt.serverName,
				promptName: file.mcpPrompt.promptName,
				content: file.textContent ?? '',
				arguments: file.mcpPrompt.arguments
			});

			continue;
		}

		if (category === FileTypeCategory.IMAGE) {
			if (file.preview) {
				let base64Url = file.preview;

				if (isSvgMimeType(file.type)) {
					try {
						base64Url = await svgBase64UrlToPngDataURL(base64Url);
					} catch (error) {
						console.error('Failed to convert SVG to PNG for database storage:', error);
						failedFiles.push(file.name);
					}
				} else if (isWebpMimeType(file.type)) {
					try {
						base64Url = await webpBase64UrlToPngDataURL(base64Url);
					} catch (error) {
						console.error('Failed to convert WebP to PNG for database storage:', error);
						failedFiles.push(file.name);
					}
				}

				extras.push({
					type: AttachmentType.IMAGE,
					name: file.name,
					base64Url
				});
			}
		} else if (category === FileTypeCategory.AUDIO) {
			// Process audio files (MP3 and WAV)
			try {
				const base64Data = await readFileAsBase64(file.file);

				extras.push({
					type: AttachmentType.AUDIO,
					name: file.name,
					base64Data: base64Data,
					mimeType: file.type
				});
			} catch (error) {
				console.error(`Failed to process audio file ${file.name}:`, error);
			}
		} else if (category === FileTypeCategory.VIDEO) {
			try {
				const base64Data = await readFileAsBase64(file.file);

				extras.push({
					type: AttachmentType.VIDEO,
					name: file.name,
					base64Data,
					mimeType: getVideoMimeType(file)
				});
			} catch (error) {
				console.error(`Failed to process video file ${file.name}:`, error);
			}
		} else if (category === FileTypeCategory.PDF) {
			try {
				// Always get base64 data for preview functionality
				const base64Data = await readFileAsBase64(file.file);
				const currentConfig = config();
				// Use per-model vision check for router mode
				const hasVisionSupport = activeModelId
					? modelsStore.modelSupportsVision(activeModelId)
					: false;

				// Force PDF-to-text for non-vision models
				let shouldProcessAsImages = Boolean(currentConfig.pdfAsImage) && hasVisionSupport;

				// If user had pdfAsImage enabled but model doesn't support vision, update setting and notify
				if (currentConfig.pdfAsImage && !hasVisionSupport) {
					// Update the setting in localStorage
					settingsStore.updateConfig('pdfAsImage', false);

					// Show toast notification to user
					toast.warning(t('chat.pdfTextFallbackNonVision'), {
						duration: 5000
					});

					shouldProcessAsImages = false;
				}

				if (shouldProcessAsImages) {
					// Process PDF as images (only for vision models)
					try {
						const images = await convertPDFToImage(file.file);

						// Show success toast for PDF image processing
						toast.success(formatPluralizedTranslation('chat.pdfProcessedAsImages', images.length), {
							duration: 3000
						});

						extras.push({
							type: AttachmentType.PDF,
							name: file.name,
							content: `PDF file with ${images.length} pages`,
							images: images,
							processedAsImages: true,
							base64Data: base64Data
						});
					} catch (imageError) {
						console.warn(
							`Failed to process PDF ${file.name} as images, falling back to text:`,
							imageError
						);

						// Fallback to text processing
						const content = await convertPDFToText(file.file);

						extras.push({
							type: AttachmentType.PDF,
							name: file.name,
							content: content,
							processedAsImages: false,
							base64Data: base64Data
						});
					}
				} else {
					// Process PDF as text (default or forced for non-vision models)
					const content = await convertPDFToText(file.file);

					// Show success toast for PDF text processing
					toast.success(t('chat.pdfProcessedAsText'), {
						duration: 3000
					});

					extras.push({
						type: AttachmentType.PDF,
						name: file.name,
						content: content,
						processedAsImages: false,
						base64Data: base64Data
					});
				}
			} catch (error) {
				console.error(`Failed to process PDF file ${file.name}:`, error);
			}
		} else {
			try {
				const content = await readFileAsText(file.file);

				// Check if file is empty
				if (content.trim() === '') {
					console.warn(`File ${file.name} is empty and will be skipped`);
					emptyFiles.push(file.name);
				} else if (isLikelyTextFile(content)) {
					const textExtra: DatabaseMessageExtraTextFile = {
						type: AttachmentType.TEXT,
						name: file.name,
						content: content
					};

					if (file.source) {
						textExtra.source = file.source;
					}

					extras.push(textExtra);
				} else {
					console.warn(`File ${file.name} appears to be binary and will be skipped`);
				}
			} catch (error) {
				console.error(`Failed to read file ${file.name}:`, error);
			}
		}
		// Every supplied attachment must have a representation or an explicit failure.
		if (extras.length === extraCount && emptyFiles.length === emptyCount) {
			failedFiles.push(file.name);
		}
		const extra = extras.at(-1);
		if (
			extras.length > extraCount &&
			extra?.type === AttachmentType.PDF &&
			(extra.processedAsImages ? !extra.images?.length : !extra.content.trim())
		) {
			emptyFiles.push(file.name);
		}
	}

	return { extras, emptyFiles, failedFiles };
}
