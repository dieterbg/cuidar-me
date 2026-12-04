import { redirect } from 'next/navigation';

export default function CadastroPage() {
    redirect('/paciente?modo=cadastro');
}
