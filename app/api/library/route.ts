import { libraryResponse, addLibrary, removeLibrary } from "@/src/server";

export const runtime = "nodejs";
export const GET = libraryResponse;
export const POST = addLibrary;
export const DELETE = removeLibrary;
