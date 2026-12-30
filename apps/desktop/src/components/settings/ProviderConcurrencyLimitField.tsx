import { useTranslation } from "react-i18next";
import { Field, Input } from "../ui";
import { parseProviderConcurrencyLimit } from "./provider-concurrency-setting";

export function ProviderConcurrencyLimitField({
  value,
  disabled,
  onChange,
}: {
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const { t } = useTranslation();
  const parsed = parseProviderConcurrencyLimit(value);

  return (
    <Field
      label={t("settings.providerConcurrencyLimit")}
      hint={t("settings.providerConcurrencyLimitHint")}
    >
      <Input
        type="text"
        inputMode="numeric"
        value={value}
        disabled={disabled}
        aria-invalid={!parsed.valid}
        onChange={(event) => onChange(event.target.value)}
      />
      {!parsed.valid ? <span role="alert">{t("settings.providerConcurrencyLimitInvalid")}</span> : null}
    </Field>
  );
}
