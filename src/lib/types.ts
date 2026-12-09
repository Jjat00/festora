import type { ProjectType, ProjectStatus } from "@prisma/client";

export type { ProjectType, ProjectStatus };

export interface CreateProjectInput {
  name: string;
  clientName: string;
  type: ProjectType;
  date: Date;
  pin?: string;
  selectionDeadline?: Date;
}

export interface UpdateProjectInput {
  name?: string;
  clientName?: string;
  type?: ProjectType;
  date?: Date;
  pin?: string | null;
  slug?: string;
  coverKey?: string;
  coverPhrase?: string | null;
  status?: ProjectStatus;
  selectionDeadline?: Date | null;
  guestUploads?: boolean;
  guestUploadsUntil?: Date | null;
  storageLimitGb?: number | null;
  theme?: string;
}

export interface UploadFileInfo {
  filename: string;
  contentType: string;
}

export interface PresignedUrlResult {
  objectKey: string;
  thumbnailKey: string;
  uploadUrl: string;
  thumbnailUploadUrl: string;
  /** Null si la clave del original no permite derivar la de la vista previa */
  previewUploadUrl: string | null;
}

export interface ConfirmUploadInput {
  objectKey: string;
  thumbnailKey: string;
  originalFilename: string;
  width?: number;
  height?: number;
  size: number;
}
