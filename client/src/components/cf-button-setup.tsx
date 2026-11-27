import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";

const BUTTON_CODE = `<form method="post" action="https://toolkit.fearlessmarketinglab.com/api/auth/cf-login-button" target="_top">
  <input type="hidden" name="email" value="{{contact.email_address}}">
  <button type="submit" style="background:#dc0000;color:#fff;border:0;border-radius:8px;padding:16px 28px;font:700 18px/1.2 Arial,sans-serif;cursor:pointer">
    Access the Toolkit
  </button>
</form>`;

export function CfButtonSetup() {
  const { toast } = useToast();
  async function copyCode() {
    try {
      await navigator.clipboard.writeText(BUTTON_CODE);
      toast({ title: "Button code copied" });
    } catch {
      toast({ title: "Could not copy", description: "Select and copy the code below.", variant: "destructive" });
    }
  }
  return (
    <div className="space-y-4 text-sm">
      <ol className="list-decimal space-y-2 pl-5">
        <li>Publish the Toolkit update before replacing your existing ClickFunnels button.</li>
        <li>In the ClickFunnels members dashboard editor, add an <strong>HTML/JS</strong> element from <strong>MISC</strong>, then choose <strong>Open Code Editor</strong>.</li>
        <li>Paste the code below. In that element’s <strong>Advanced</strong> settings, enable <strong>Dynamically Populated</strong> so ClickFunnels fills in the signed-in member’s email.</li>
        <li>Save and publish the ClickFunnels page. Test on the live page while signed in as an active member, then remove the old link button.</li>
      </ol>
      <Button variant="outline" size="sm" onClick={copyCode} data-testid="button-copy-cf-button-code">
        Copy button code
      </Button>
      <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded bg-muted p-3 text-xs" data-testid="cf-button-code">{BUTTON_CODE}</pre>
      <p className="text-muted-foreground">
        Uses the published Toolkit site, not this preview. This button has no link to preview on hover or copy through “Copy link address.”
        It submits the email privately in the request body; the existing membership check still applies.
        This is not a signed identity handoff and does not prevent access through browser developer tools.
      </p>
      <details>
        <summary className="cursor-pointer font-medium">If the button says no email was provided</summary>
        <p className="mt-2 text-muted-foreground">
          Check Dynamically Populated is enabled and test the published members page, not the editor.
          The email field must resolve to the logged-in member’s email, not the literal placeholder.
          Never replace it with your own fixed email address.
        </p>
      </details>
    </div>
  );
}
