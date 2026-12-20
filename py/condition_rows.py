"""
作問条件の「行の並び」を扱う。

1回の作問は、1つ以上の「行」でできている。行には、次のものが入っている:
    MIN, MAX: 桁数の範囲 / UNIT: 口数 / NUM: その行で作る問題数
    SUB:      計算モード(1=加算 / 0=加減算 / -1=マイナス算)
    SUBS:     ランダムモードのときだけ、SUBの代わりに持つ。抽選するモードのリスト(例 [1,0])
    そのほか、problem_generator.pyのconfigの任意項目(CARRY_LEVELなど。指定したものだけ)
ランダムモードでない行は、problem_generator.pyのconfigとまったく同じ形をしている。

作問そのものはproblem_generator.pyが行い、ここでは次のことだけをする:
    行と問題ごとに、使うconfigを決める(ランダムモードの抽選を含む)
    行の順に問題を作って、1つの並びにまとめる

このファイルは画面表示にもファイルの読み書きにも依存しない。
"""

import random

import problem_generator


MODE_LABELS={1:"加算",0:"加減算",-1:"マイナス算"}

#計算モードによっては使わない任意項目。加算では両方、加減算では「マイナス算だけ」の方を使わない
SUBTRACTION_KEYS=(
    "NEGATIVE_RATIO","AUTO_NEGATIVE_RATIO_MIN","AUTO_NEGATIVE_RATIO_MAX",
    "MAX_CONSECUTIVE_NEGATIVES","ALLOW_NEGATIVE_LAST",
)
MINUS_ONLY_KEYS=("ALLOW_NEGATIVE_FIRST","CROSSINGS_MIN","CROSSINGS_MAX","FINAL_SIGN","CROSSING_DEPTH","COMPLEMENT_EXTENSION")


#==============================
# 行の読み取り
#==============================

def modes_of(row):
    """その行で使う計算モードのリスト。ランダムモードなら2つ以上、そうでなければ1つ。"""
    return list(row["SUBS"]) if row.get("SUBS") else [row.get("SUB")]


def mode_text(row):
    """計算モードの表示名(例 "加減算"、"ランダム(加算/加減算)")"""
    labels=[MODE_LABELS.get(mode,"?") for mode in modes_of(row)]
    return labels[0] if len(labels)==1 else f"ランダム({'/'.join(labels)})"


def _without_unused_options(row):
    """その行のどの計算モードでも使わない任意項目を外した写しを返す。"""
    modes=modes_of(row)
    unused=[]
    if not any(mode in (0,-1) for mode in modes):
        unused.extend(SUBTRACTION_KEYS)
    if -1 not in modes:
        unused.extend(MINUS_ONLY_KEYS)
    return {key:value for key,value in row.items() if key not in unused}


def normalize_row(row):
    """画面から受け取った行を、記録に残す形に整える。
    使わない項目を外し、モードが1つだけのSUBSは普通の行(SUB)に直す。"""
    row=dict(row)
    modes=sorted(set(modes_of(row)),reverse=True)   #加算・加減算・マイナス算の順
    row.pop("SUBS",None)
    row.pop("SUB",None)
    if len(modes)==1:
        row["SUB"]=modes[0]
    else:
        row["SUBS"]=modes
    return _without_unused_options(row)


def config_for_problem(row,mode):
    """この行の1問を、計算モードmodeで作るときのconfig(problem_generator.py用)。"""
    config={key:value for key,value in row.items() if key!="SUBS"}
    config["SUB"]=mode
    config["NUM"]=1
    return _without_unused_options(config)


#==============================
# 作問
#==============================

def check_rows(rows):
    """全部の行を、作り始める前に調べる。
    戻り値: (errors, warnings)。problem_generator.check_config()と同じで、errorsがあれば作れない。"""
    errors=[]
    warnings=[]
    for index,row in enumerate(rows):
        label=f"条件{index+1}: " if len(rows)>1 else ""   #どの条件のことか(1つだけなら付けない)
        for mode in modes_of(row):
            found_errors,found_warnings=problem_generator.check_config(config_for_problem(row,mode))
            for found,messages in ((found_errors,errors),(found_warnings,warnings)):
                #ランダムモードでは、モードごとに同じ知らせが出ることがあるので、重ねない
                messages.extend(label+text for text in found if label+text not in messages)
    return errors,warnings


def draw_modes(modes,count):
    """ランダムモードの抽選。count問ぶんの計算モードを、出す順に返す。
    選んだモードがどれも最低1問は出るようにし、残りを抽選して、順番を混ぜる。
    問題数がモードの数より少ないときは、すべて抽選で決める。"""
    if len(modes)==1:
        return list(modes)*count
    if count<len(modes):
        return random.choices(modes,k=count)
    drawn=list(modes)+random.choices(modes,k=count-len(modes))
    random.shuffle(drawn)
    return drawn


def generate_rows(rows):
    """行の順に問題を作り、1つのリストにして返す。
    中身はproblem_generator.generate_problem_details()と同じで、1問ごとに次の2つを足す:
        "row": 何番目の行の問題か(0から) / "sub": その問題の計算モード
    作れなければProblemGenerationErrorを送出する。"""
    details=[]
    for index,row in enumerate(rows):
        for number,mode in enumerate(draw_modes(modes_of(row),row["NUM"]),start=1):
            try:
                detail=problem_generator.generate_problem_details(config_for_problem(row,mode))[0]
            except problem_generator.ProblemGenerationError as error:
                #1問ずつ作っているので、元のメッセージはいつも「1問目: 」で始まる。正しい番号に直す
                text=str(error).removeprefix("1問目: ")
                raise problem_generator.ProblemGenerationError(
                    f"条件{index+1}の{number}問目: {text}" if len(rows)>1 else f"{number}問目: {text}"
                ) from error
            details.append({**detail,"row":index,"sub":mode})
    return details
