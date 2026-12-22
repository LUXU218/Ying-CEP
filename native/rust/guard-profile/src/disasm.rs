use iced_x86::{Decoder, DecoderOptions, Instruction, InstructionInfoFactory, Mnemonic, OpAccess, OpKind, Register};

// Keep instruction bytes in the PE image. Comparing typed operands avoids
// allocating and reparsing assembly text for every candidate.
pub struct Decoded<'a> {
    pub instruction: Instruction,
    pub bytes: &'a [u8],
    pub address: u32,
}

impl Decoded<'_> {
    pub fn next_ip(&self) -> u32 {
        self.instruction.next_ip() as u32
    }

    pub fn mnemonic(&self) -> Mnemonic {
        self.instruction.mnemonic()
    }

    pub fn is_call(&self) -> bool {
        self.mnemonic() == Mnemonic::Call
    }

    pub fn is_jump(&self) -> bool {
        self.instruction.is_jcc_short_or_near() || matches!(self.mnemonic(),
            Mnemonic::Jmp | Mnemonic::Jcxz | Mnemonic::Jecxz | Mnemonic::Jrcxz)
    }

    pub fn direct_branch_target(&self) -> Option<u32> {
        let target = self.instruction.near_branch_target();
        (target != 0 && (self.is_call() || self.is_jump())).then_some(target as u32)
    }

    pub fn calls(&self, target: u32) -> bool {
        self.is_call() && self.direct_branch_target() == Some(target)
    }

    pub fn mov(&self, dst: Register, src: Register) -> bool {
        self.mnemonic() == Mnemonic::Mov && self.instruction.op0_register() == dst
            && self.instruction.op1_register() == src
    }

    pub fn qword_at(&self, base: Register, disp: u64) -> bool {
        let op = &self.instruction;
        op.op0_kind() == OpKind::Memory && op.memory_size().size() == 8
            && op.memory_base() == base && op.memory_index() == Register::None
            && op.memory_displacement64() == disp
            && !matches!(op.memory_segment(), Register::FS | Register::GS)
    }

    pub fn writes_rsp(&self) -> bool {
        InstructionInfoFactory::new().info(&self.instruction).used_registers().iter().any(|reg| {
            reg.register() == Register::RSP && matches!(
                reg.access(), OpAccess::Write | OpAccess::ReadWrite | OpAccess::CondWrite | OpAccess::ReadCondWrite
            )
        })
    }
}

pub fn decode(bytes: &[u8], ip: u32) -> Vec<Decoded<'_>> {
    instructions(bytes, ip).collect()
}

pub(crate) fn instructions(bytes: &[u8], ip: u32) -> impl Iterator<Item = Decoded<'_>> {
    Decoder::with_ip(64, bytes, ip as u64, DecoderOptions::NONE).into_iter()
        .take_while(|op| !op.is_invalid())
        .map(move |instruction| {
            let start = (instruction.ip() - ip as u64) as usize;
            Decoded { address: instruction.ip() as u32, bytes: &bytes[start..start + instruction.len()], instruction }
        })
}
