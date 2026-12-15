import { lastPart } from "@/paths";

/** The last part of a path: «index.html» of «site/index.html». */
export const fileName = (path: string): string => lastPart(path);
