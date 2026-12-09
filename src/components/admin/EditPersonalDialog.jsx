import { useEffect, useRef, useState } from "react";
import { Save, X } from "lucide-react";
import { opcionesTurnoPersonal } from "../../lib/turnos-personal";

const ROLES = ["Operador", "Supervisor", "Rigger", "Jefe de Area", "Administrador"];

export default function EditPersonalDialog({ draft, proyectos, especialidades, saving, onChange, onClose, onSave }) {
  const dialogRef = useRef(null);
  const [error, setError] = useState("");

  useEffect(() => {
    const dialog = dialogRef.current;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  const field = (name, label, props = {}) => (
    <label>
      {label}
      <input {...props} value={draft[name] ?? ""} onChange={event => onChange(name, event.target.value)} />
    </label>
  );
  const select = (name, label, options) => (
    <label>
      {label}
      <select value={draft[name] ?? ""} onChange={event => onChange(name, event.target.value)}>
        {options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
    </label>
  );

  const submit = async event => {
    event.preventDefault();
    setError("");
    const message = await onSave();
    if (message) setError(message);
  };

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="edit-personal-title"
      onCancel={event => {
        event.preventDefault();
        if (!saving) onClose();
      }}
    >
      <form onSubmit={submit}>
        <header>
          <h2 id="edit-personal-title">Editar trabajador</h2>
          <button type="button" className="close" onClick={onClose} disabled={saving} aria-label="Cerrar edición">
            <X size={20} />
          </button>
        </header>
        <div className="body">
          <fieldset className="fields" disabled={saving}>
            {field("nombre_completo", "Nombre completo", { required: true, autoFocus: true })}
            {field("rut", "RUT", { required: true })}
            {field("whatsapp", "WhatsApp", { required: true, type: "tel" })}
            {field("email", "Correo de acceso web", { type: "email" })}
            {select("rol", "Rol", ROLES.map(role => ({ value: role, label: role === "Jefe de Area" ? "Jefe de Área" : role })))}
            {select("especialidad_id", "Especialidad", [
              { value: "", label: "Sin especialidad" },
              ...especialidades.map(e => ({ value: e.id, label: e.nombre_oficial })),
            ])}
            {select("proyecto_actual_id", "Proyecto", [
              { value: "", label: "Sin asignar" },
              ...proyectos.map(p => ({ value: p.id, label: p.codigo_cc + " — " + p.nombre_proyecto })),
            ])}
            {select("turno_tipo", "Turno", opcionesTurnoPersonal(draft.turno_tipo).map(turno => ({ value: turno, label: turno })))}
            {select("jornada_tipo", "Jornada", [{ value: "Dia", label: "Día" }, { value: "Noche", label: "Noche" }])}
            {field("foto_url", "Enlace de foto", { inputMode: "url" })}
          </fieldset>
        </div>
        <footer>
          {error && <p role="alert">{error}</p>}
          <div className="actions">
            <button type="button" onClick={onClose} disabled={saving}>Cancelar</button>
            <button type="submit" className="primary" disabled={saving}>
              <Save size={16} /> {saving ? "Guardando…" : "Guardar cambios"}
            </button>
          </div>
        </footer>
      </form>
      <style jsx>{`
        dialog {
          box-sizing: border-box;
          position: fixed;
          inset: 0;
          margin: auto;
          width: min(46rem, calc(100% - 24px));
          max-height: calc(100dvh - 24px);
          padding: 0;
          border: 1px solid var(--border-container);
          border-radius: 14px;
          background: var(--bg-container);
          color: var(--color-text);
          overflow: hidden;
        }
        dialog::backdrop { background: rgba(15, 23, 42, 0.65); }
        form { display: flex; flex-direction: column; max-height: inherit; }
        header, footer { flex: 0 0 auto; padding: 14px 20px; }
        header { display: flex; align-items: center; justify-content: space-between; border-bottom: 1px solid var(--border-container); }
        h2 { margin: 0; font-size: 19px; line-height: 1.2; }
        .body { min-height: 0; overflow: auto; padding: 18px 20px; }
        .fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 220px), 1fr)); gap: 14px; min-width: 0; border: 0; padding: 0; margin: 0; }
        .fields :global(label) { display: grid; gap: 5px; min-width: 0; font-size: 13px; font-weight: 600; }
        .fields :global(input), .fields :global(select) { box-sizing: border-box; display: block; width: 100%; min-height: 40px; padding: 8px 10px; border: 1px solid var(--border-input); border-radius: 8px; background: var(--bg-input); color: var(--color-input-text); font: inherit; font-weight: 400; }
        .fields :global(select) { text-overflow: ellipsis; }
        footer { border-top: 1px solid var(--border-container); }
        footer p { margin: 0 0 10px; color: #c21a25; font-size: 13px; }
        .actions { display: flex; flex-wrap: wrap; gap: 8px; justify-content: flex-end; }
        button { display: inline-flex; gap: 6px; align-items: center; justify-content: center; min-height: 40px; padding: 8px 12px; border: 1px solid var(--border-input); border-radius: 8px; background: var(--bg-container); color: var(--color-text); font: inherit; font-size: 13px; font-weight: 600; cursor: pointer; }
        button:disabled { opacity: .65; cursor: wait; }
        .close { padding: 6px; border-color: transparent; }
        .primary { border-color: transparent; background: var(--color-primary-hover); color: white; }
      `}</style>
    </dialog>
  );
}
