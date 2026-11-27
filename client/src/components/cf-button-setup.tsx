import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { CF_NATIVE_BUTTON_CODE } from "@/lib/cf-native-button-code";

export function CfButtonSetup() {
  const { toast } = useToast();
  async function copyCode() {
    try {
      await navigator.clipboard.writeText(CF_NATIVE_BUTTON_CODE);
      toast({ title: "Native button connection code copied" });
    } catch {
      toast({ title: "Could not copy", description: "Select and copy the code below.", variant: "destructive" });
    }
  }
  return (
    <div className="space-y-4 text-sm">
      <p>
        Keep a regular ClickFunnels Button element and edit its text, colors, and styling in ClickFunnels.
        The code below connects that button to the Toolkit; it does not create a visible HTML button.
      </p>
      <ol className="list-decimal space-y-2 pl-5">
        <li>Publish the Toolkit update before changing the live ClickFunnels page.</li>
        <li>In the ClickFunnels members dashboard editor, keep or add a normal <strong>Button</strong> element. Set its text to <strong>Access the Toolkit</strong>, or any label you prefer.</li>
        <li>Remove its old email login URL. Under <strong>Button action on click</strong>, select <strong>Nothing Happens</strong> (or <strong>No Link</strong>). Do not use Go To or Submit Order/Form.</li>
        <li>On that button element, open <strong>Advanced → Logic → Add Custom Attribute</strong>. Enter the name <code className="rounded bg-muted px-1">data-fia-toolkit</code> and value <code className="rounded bg-muted px-1">login</code>, without quotation marks, then save the attribute.</li>
        <li>Add one <strong>HTML/JS</strong> element from <strong>MISC</strong> on the same page. Choose <strong>Open Code Editor</strong> and paste the connection code below. This is only a background helper, not a replacement button.</li>
        <li>In the <strong>HTML/JS element’s</strong> Advanced settings, enable <strong>Dynamically Populated</strong> so ClickFunnels fills in the signed-in member’s email. Keep this helper enabled for all devices; do not delete it or put it inside a condition that excludes members.</li>
        <li>Save and publish the ClickFunnels page. Test the native button on the live page while signed in as an active member—not inside the editor. Remove the previous custom HTML button, if you installed it.</li>
      </ol>
      <Button variant="outline" size="sm" onClick={copyCode} data-testid="button-copy-cf-button-code">
        Copy native button connection code
      </Button>
      <details>
        <summary className="cursor-pointer font-medium">View connection code</summary>
        <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-all rounded bg-muted p-3 text-xs" data-testid="cf-button-code">{CF_NATIVE_BUTTON_CODE}</pre>
      </details>
      <p className="text-muted-foreground">
        Opens the published Toolkit in the same tab. There is no email login URL to preview on hover or copy through “Copy link address.”
        The helper submits the member’s email in the request body; the existing membership check still applies.
        This is not a signed identity handoff and does not prevent access through browser developer tools.
      </p>
      <details>
        <summary className="cursor-pointer font-medium">Troubleshooting and multiple buttons</summary>
        <ul className="mt-2 list-disc space-y-2 pl-5 text-muted-foreground">
          <li>If clicking does nothing, check the custom attribute’s name and value, confirm the helper code is on this page, and test the published page. The editor does not run custom JavaScript.</li>
          <li>If the button cannot read the member email, check Dynamically Populated on the HTML/JS helper and sign into the live members area. The email field must resolve to the member’s email, not the literal placeholder. Never replace it with a fixed email address.</li>
          <li>For separate desktop and mobile buttons, add the same custom attribute to each button. Install the helper code only once per page.</li>
          <li>You can change button text, colors, spacing, and styling at any time. Keep the custom attribute and the Nothing Happens / No Link action in place.</li>
        </ul>
      </details>
    </div>
  );
}
