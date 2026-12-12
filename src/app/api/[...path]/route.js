import "../../../server/handlers";
import { dispatch } from "../../../server/router";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const handler = (req, { params }) => dispatch(req, params);
export { handler as GET, handler as POST, handler as PUT, handler as PATCH, handler as DELETE };
