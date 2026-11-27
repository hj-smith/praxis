import { redirect } from "next/navigation";

export default function LanguagePage() {
	redirect("/chat/new?language=1");
}
