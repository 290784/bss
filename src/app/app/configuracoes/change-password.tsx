"use client";
import { useActionState } from "react";
import { Card, CardHeader } from "@/components/ui/primitives";
import { ActionForm, Field, FormMessage, Input, SubmitButton } from "@/components/ui/form";
import { changePasswordAction } from "./actions";

export function ChangePassword() {
  const [state, action, pending] = useActionState(changePasswordAction, null);
  const fe = state && !state.ok ? state.fieldErrors : undefined;
  return (
    <Card>
      <CardHeader art="shield" title="Trocar senha" />
      <ActionForm action={action} className="flex flex-col gap-4 px-5 pt-3 pb-5 sm:px-6 sm:pb-6" noValidate>
        <FormMessage state={state} />
        <Field label="Senha atual" htmlFor="pw-current" error={fe?.current}>
          <Input id="pw-current" name="current" type="password" autoComplete="current-password" required aria-invalid={!!fe?.current} />
        </Field>
        <Field label="Nova senha" htmlFor="pw-next" error={fe?.next} hint="Pelo menos 10 caracteres.">
          <Input id="pw-next" name="next" type="password" autoComplete="new-password" required minLength={10} aria-invalid={!!fe?.next} />
        </Field>
        <Field label="Repita a nova senha" htmlFor="pw-confirm" error={fe?.confirm}>
          <Input id="pw-confirm" name="confirm" type="password" autoComplete="new-password" required aria-invalid={!!fe?.confirm} />
        </Field>
        <div><SubmitButton pending={pending} pendingLabel="Trocando…">Trocar senha</SubmitButton></div>
      </ActionForm>
    </Card>
  );
}
