export type Quality = 'LOSSLESS' | 'HIGH' | 'LOW';

export type FlacTier = 'ULTRA_HIRES' | 'HIRES' | 'HIGH_RESOLUTION' | 'LOSSLESS';

export interface QobuzTrack {
  upstreamId: string;
  title: string;
  artist?: string;
  album?: string;
  duration?: number;
  artworkURL?: string;
  format?: string;
  audioQuality?: string;
  audioModes?: string[];
  atmos?: boolean;
}

export interface QobuzStream {
  url: string;
  format?: string;
  quality?: string;
  codec?: string;
  container?: string;
  manifest?: 'none' | 'hls' | 'dash';
  encrypted?: boolean;
  sampleRate?: number;
  bitDepth?: number;
  bitrate?: number;
  tier?: FlacTier;
  audioMode?: string;
  decrypt?: 'deezer';
  decryptKey?: string;
  decryptSize?: number;
  headers?: Record<string, string>;
}

export interface QobuzProvider {
  search(query: string, quality: Quality, atmos: string): Promise<QobuzTrack[]>;
  getStream(trackId: string, quality: Quality, atmos: string): Promise<QobuzStream | null>;
}

export interface PublicTrack extends Omit<QobuzTrack, 'upstreamId'> {
  id: string;
}
